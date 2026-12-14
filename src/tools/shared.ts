import { z } from 'zod';

// zod 4 dropped `.strict(message)` and `required_error`. These error maps keep each message to its
// one case; any other issue returns undefined and keeps zod's own text.
export const unknownArgument = (message: string) => (iss: { code?: string }) =>
  iss.code === 'unrecognized_keys' ? message : undefined;
export const whenMissing = (message: string) => (iss: { input?: unknown }) =>
  iss.input === undefined ? message : undefined;

// Output schemas. A tool that declares one must return `structuredContent`
// matching it on every result that is not `isError`: the SDK refuses the
// result otherwise, and a client validates it again with unknown keys refused.

export const fileRowSchema = z.object({
  id: z.number(),
  path: z.string(),
  pkg: z.string(),
  language: z.string(),
  size: z.number(),
});

export const docEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
});

export const searchHitSchema = z.object({
  path: z.string(),
  pkg: z.string(),
  language: z.string(),
  line: z.number(),
  text: z.string(),
});

// Read back from the index's props_json and events_json, so extra keys pass.
export const propSchema = z
  .object({
    name: z.string(),
    type: z.string(),
    optional: z.boolean(),
    default: z.string().optional(),
    description: z.string().optional(),
    since: z.string().optional(),
  })
  .passthrough();

export const eventSchema = z
  .object({
    name: z.string(),
    signature: z.string(),
    description: z.string().optional(),
  })
  .passthrough();
