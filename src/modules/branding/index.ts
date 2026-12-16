import { Router } from 'express';
import { z } from 'zod';
import { audit } from '../../core/audit';
import { ROLES, authenticate, getAuth, requireRole } from '../../core/auth';
import { AppError } from '../../core/errors';
import { ok, parse, route } from '../../core/http';
import { defineModule } from '../../core/module';
import { LOGO_MAX_BYTES, imageSize, readLogo, removeLogo, saveLogo, sniffImage } from '../../core/report';

const router = Router();

const logoBody = z.object({ data: z.string().min(1).max(Math.ceil((LOGO_MAX_BYTES * 4) / 3) + 4) });

// Public so the sign-in page and printed views can show it; a logo is not sensitive
router.get(
  '/logo',
  route(async (_req, res) => {
    const logo = await readLogo();
    if (!logo) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=300').type(logo.type).send(logo.data);
  })
);

router.put(
  '/logo',
  authenticate,
  requireRole(ROLES.ADMIN),
  route(async (req, res) => {
    const data = Buffer.from(parse(logoBody, req.body).data.replace(/^data:[^,]*,/, ''), 'base64');
    const type = sniffImage(data);
    if (!type || !imageSize(data)) throw new AppError('VALIDATION_FAILED', 'Upload the logo as a PNG or JPEG image');
    if (data.length > LOGO_MAX_BYTES) throw new AppError('VALIDATION_FAILED', 'The logo must be 512 KB or smaller');
    await saveLogo(data, type, getAuth(req).userId);
    await audit(req, 'BRANDING_LOGO', 'Branding', null, { type, bytes: data.length });
    ok(res, { type, bytes: data.length });
  })
);

router.delete(
  '/logo',
  authenticate,
  requireRole(ROLES.ADMIN),
  route(async (req, res) => {
    await removeLogo();
    await audit(req, 'BRANDING_LOGO_REMOVE', 'Branding', null, {});
    ok(res, { removed: true });
  })
);

export default defineModule({ path: '/branding', router });
