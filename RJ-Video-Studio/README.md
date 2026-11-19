# RJ Video Studio

Early browser-based prototype for converting short videos into RJ RJV1 monochrome frame files.

## Run locally

Requirements: Node.js 20.19+ or 22.12+.

```bash
npm install
npm run dev
```

Run the RJV1 structural validation tests and create a production build:

```bash
npm test
npm run build
npm run preview
```

## Current prototype scope

- Responsive desktop/mobile interface
- Select or drag in a video
- Decode videos locally with FFmpeg.wasm (input compatibility depends on FFmpeg's enabled codecs)
- 1, 2, 5, or 10 FPS output
- Fit the full source frame into 128×64 with black letterbox/pillarbox
- Floyd–Steinberg monochrome dithering
- 1-bit, MSB-first, row-major pixel packing
- RJV1 40-byte header with a random 8-byte Video ID
- Validate RJV1 headers, supported settings, frame payload size, and Video ID
- Download the generated `.rjv` file
- Persist converted videos in the Computer library using IndexedDB
- Preview, download, rename, delete, and inspect saved Computer library videos
- Automatic filename numbering while preserving each RJV1 Video ID
- Supabase Cloud library support for authenticated accounts with one registered RJ device
- Private Cloud RJV and first-frame thumbnail storage with owner-scoped database/storage policies
- Source processing remains local in the browser

## Important limitations

This is the first converter prototype, not the complete product. It now uses FFmpeg.wasm in the browser to inspect video duration, decode a first-frame preview, extract grayscale frames, and encode RJV1 without uploading the source video. FFmpeg core files are loaded from jsDelivr on first use, so an internet connection is required to initialize the decoder. Actual format support depends on the FFmpeg core build and input codec.

The Computer library is implemented locally in IndexedDB and does not store thumbnails. Cloud support requires a Supabase project and the setup below. RJ microSD communication and local transfer are not implemented in this prototype.

### Configure Supabase Cloud

1. Copy `.env.example` to `.env.local` and set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` using the project's URL and public anon/publishable key. Never use a service-role key in the browser.
2. Apply `supabase/migrations/202611050001_cloud_library.sql` to the Supabase project, for example in its SQL Editor. The migration creates private buckets, metadata and device tables, RLS/storage policies, and server-side RPCs for filename allocation, device enrollment, and cloud mutations.
3. Configure Supabase Auth email/password sign-up and confirm the email if email confirmation is enabled.
4. Restart `npm run dev`, create an account, sign in, and register one RJ device. Device IDs must use letters, numbers, or hyphens; device passwords must be 8–32 alphanumeric characters and are stored as salted hashes.

The application uploads the RJV file and its first-frame thumbnail as separate private Storage objects. If the original frame is no longer in memory, select the source video when prompted to regenerate the thumbnail; thumbnails are never persisted in the Computer library or embedded in RJV files. Cloud operations cannot be exercised until valid project configuration and the migration are supplied.

The converter has not yet been verified in a real browser session or validated against the ESP32 player. The GitHub Actions workflow runs the Node tests and Vite production build; confirm its status before opening the pull request. Do not treat the format as production-frozen until encoder/decoder test vectors and hardware playback tests pass.
