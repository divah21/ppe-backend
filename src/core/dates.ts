const zoneOrDefault = (zone: string | undefined) => {
  try {
    if (zone) return new Intl.DateTimeFormat('en-CA', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    // Sequelize also accepts offsets such as +02:00 that Intl does not
  }
  return 'Africa/Harare';
};

/** The mine's time zone; the database session uses the same variable (database/db.js). */
export const APP_TIME_ZONE = zoneOrDefault(process.env.DB_TIMEZONE);

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: APP_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

/**
 * YYYY-MM-DD of an instant as the mine's calendar reads it. Slicing toISOString() gives the UTC
 * day instead, which is a day early for anything stored at local midnight.
 */
export const localDay = (value: Date | string) => dayFormat.format(new Date(value));
