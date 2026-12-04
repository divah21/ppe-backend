'use strict';

// Idle sign-out: auth_sessions records when the person last acted (src/core/sessions.ts adds the
// same column at startup). The seeded 30-minute session timeout, never chosen by an admin, moves
// to the new 15-minute default; a value an admin set is kept, brought within the new 5-240 range.
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`
      ALTER TABLE IF EXISTS auth_sessions
        ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
      UPDATE settings SET value = '15', updated_at = NOW()
      WHERE category = 'security' AND key = 'sessionTimeout' AND value = '30' AND updated_by IS NULL;
      UPDATE settings
      SET value = CASE WHEN CAST(value AS INT) > 240 THEN '240' ELSE '5' END, updated_at = NOW()
      WHERE category = 'security' AND key = 'sessionTimeout'
        AND CASE WHEN value ~ '^[0-9]{1,6}$' THEN CAST(value AS INT) NOT BETWEEN 5 AND 240 ELSE FALSE END;
    `);
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query('ALTER TABLE IF EXISTS auth_sessions DROP COLUMN IF EXISTS last_activity_at;');
  },
};
