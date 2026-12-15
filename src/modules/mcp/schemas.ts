import { z } from 'zod';

export const tokenBody = z.object({ name: z.string().trim().min(2, 'Name the token, for example “Claude Desktop”').max(80) });
