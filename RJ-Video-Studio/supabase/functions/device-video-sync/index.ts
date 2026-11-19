import { handleDeviceVideoSync } from './handler.js';

// Supabase Edge Function (Deno runtime) entry point
if (typeof Deno !== 'undefined' && 'serve' in Deno) {
  // @ts-ignore: Deno runtime environment
  Deno.serve((req: Request) => handleDeviceVideoSync(req));
}

export { handleDeviceVideoSync };
