import { handleDeviceDisplaySync } from './handler.js';

// Supabase Edge Function (Deno runtime) entry point
if (typeof Deno !== 'undefined' && 'serve' in Deno) {
  // @ts-ignore: Deno runtime environment
  Deno.serve((req: Request) => handleDeviceDisplaySync(req));
}

export { handleDeviceDisplaySync };
