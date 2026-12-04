import { z } from 'zod';

export const loginBody = z.object({
  username: z.string().trim().min(1, 'Enter your username').max(100),
  password: z.string().min(1, 'Enter your password').max(200),
});

/** The password rule for every way of choosing a password. */
export const newPasswordField = z
  .string()
  .min(8, 'Use at least 8 characters')
  .max(200)
  .regex(/[A-Za-z]/, 'Include at least one letter')
  .regex(/[0-9]/, 'Include at least one number');

export const changePasswordBody = z
  .object({
    currentPassword: z.string().min(1, 'Enter your current password'),
    newPassword: newPasswordField,
  })
  .refine((v) => v.currentPassword !== v.newPassword, {
    path: ['newPassword'],
    message: 'Choose a password different from your current one',
  });

/** An authenticator code (6 digits) or a recovery code such as abcde-12345. */
export const mfaCodeBody = z.object({
  code: z.string().trim().min(6, 'Enter the code').max(20, 'Enter the code'),
});

export const passwordConfirmBody = z.object({
  password: z.string().min(1, 'Enter your password').max(200),
});
