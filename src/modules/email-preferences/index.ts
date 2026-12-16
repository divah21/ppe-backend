import { Router } from 'express';
import { z } from 'zod';
import { authenticate, getAuth } from '../../core/auth';
import { audit } from '../../core/audit';
import { ok, parse, route } from '../../core/http';
import { defineModule } from '../../core/module';
import { EMAIL_KINDS, emailPreferences, setEmailPreference } from './store';

const router = Router();
router.use(authenticate);

const preferenceBody = z.object({
  kind: z.enum(EMAIL_KINDS),
  emailed: z.boolean(),
});

// Each route reads or changes only the caller's own preferences
router.get(
  '/',
  route(async (req, res) => ok(res, await emailPreferences(getAuth(req).userId)))
);

router.put(
  '/',
  route(async (req, res) => {
    const { kind, emailed } = parse(preferenceBody, req.body);
    const { userId } = getAuth(req);
    const saved = await setEmailPreference(userId, kind, emailed);
    await audit(req, 'EMAIL_PREFERENCE_CHANGED', 'User', userId, { kind, emailed });
    ok(res, saved);
  })
);

export default defineModule({ path: '/email-preferences', router });
