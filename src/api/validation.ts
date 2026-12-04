import { z } from 'zod';

/**
 * Webhook targets come from users, so they get validated hard: HTTP(S) only,
 * no embedded credentials, no fragment. Private-network blocking is
 * intentionally left to deployment-level egress rules (see docs/SECURITY.md).
 */
export const webhookUrlSchema = z
  .string()
  .trim()
  .max(2_048)
  .superRefine((value, context) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'must be an absolute URL' });
      return;
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'must use http or https' });
    }
    if (url.username || url.password) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'must not contain credentials' });
    }
    if (url.hash) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'must not contain a fragment' });
    }
  });

export const eventTypeSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[a-zA-Z0-9_.:-]+$/, 'may only contain letters, numbers, dot, underscore, colon and dash');

export const idSchema = z.string().trim().min(3).max(64);
