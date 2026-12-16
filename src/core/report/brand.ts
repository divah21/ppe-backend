import { QueryTypes } from 'sequelize';
import { sequelize } from '../db';
import { settingValues } from '../../modules/settings/service';
import type { Brand } from './types';

type LogoType = NonNullable<Brand['logo']>['type'];

const LOGO_KEY = 'logo';
export const LOGO_MAX_BYTES = 512 * 1024;
const DEFAULT_ACCENT = '#1F3A5F';

export const readLogo = async () => {
  const [row] = await sequelize.query<{ content_type: LogoType; data: Buffer }>(`SELECT content_type, data FROM site_assets WHERE key = :key`, {
    replacements: { key: LOGO_KEY },
    type: QueryTypes.SELECT,
  });
  return row ? { type: row.content_type, data: row.data } : null;
};

const isPng = (data: Buffer) => data.length > 8 && data.readUInt32BE(0) === 0x89504e47;
const isJpeg = (data: Buffer) => data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;

/** PNG or JPEG by its first bytes, whatever the upload claimed */
export const sniffImage = (data: Buffer): LogoType | null => (isPng(data) ? 'image/png' : isJpeg(data) ? 'image/jpeg' : null);

/** Pixel size of a PNG or JPEG, or null when the file is cut short or not an image */
export const imageSize = (data: Buffer): { width: number; height: number } | null => {
  if (isPng(data)) return data.length >= 24 ? { width: data.readUInt32BE(16), height: data.readUInt32BE(20) } : null;
  if (!isJpeg(data)) return null;
  // Walk the JPEG segments to the frame header, which holds the size
  for (let i = 2; i + 9 <= data.length && data[i] === 0xff; i += 2 + data.readUInt16BE(i + 2)) {
    const marker = data[i + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: data.readUInt16BE(i + 5), width: data.readUInt16BE(i + 7) };
  }
  return null;
};

export const saveLogo = (data: Buffer, type: LogoType, userId: string) =>
  sequelize.query(
    `INSERT INTO site_assets (key, content_type, data, updated_by, updated_at) VALUES (:key, :type, :data, :userId, NOW())
     ON CONFLICT (key) DO UPDATE SET content_type = EXCLUDED.content_type, data = EXCLUDED.data, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    { replacements: { key: LOGO_KEY, type, data, userId } },
  );

export const removeLogo = () => sequelize.query(`DELETE FROM site_assets WHERE key = :key`, { replacements: { key: LOGO_KEY } });

/**
 * The organisation as Settings describe it, for the header and footer of every report. The logo
 * is only read when the caller is about to draw one.
 */
export const loadBrand = async ({ logo = true } = {}): Promise<Brand> => {
  const [s, image] = await Promise.all([settingValues(['general', 'branding']), logo ? readLogo() : null]);
  const accent = String(s['branding.accentColor']);
  return {
    organisation: String(s['general.organizationName']),
    site: String(s['branding.siteName']),
    // Stored on one line in Settings; printed one part per line
    address: String(s['branding.address'])
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean),
    footer: String(s['branding.reportFooter']),
    accent: /^#[0-9a-f]{6}$/i.test(accent) ? accent : DEFAULT_ACCENT,
    currency: String(s['general.currency']),
    logo: image,
  };
};
