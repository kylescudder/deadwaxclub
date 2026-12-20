# Cover art storage

Deadwax keeps cover art in its own bucket on Herman's shared Garage. The shared setup (`storage.env`, the `platform-storage` network and the acceptance probe) is in `Backend/deploy/README.md` under Object storage.

Cover art (`GET`/`PUT /api/covers/<path>`) is stored in Garage under its cover path. `public.cover_objects` stays the index and authorization row: RLS still decides who may write a path, and the row records the object's `size`, `sha256` and `stored_at`. A row whose `bytes` are NULL is in Garage; a row with `bytes` is a legacy cover, which the API keeps serving from the row until it is moved. The API refuses to start without the storage settings.

Rollout, in this order:
1. Install Garage on Herman and create the `platform-storage` network (deploy-core).
2. Provision the `deadwax` bucket and key, so `storage.env` exists in `/Users/kyle/platform/apps/deadwax-api/`.
3. Release the backend. Migration `0003_cover_object_storage.sql` makes `bytes` nullable and adds the metadata columns; the previous image keeps working with it.
4. Once the release is accepted, move the legacy bytes with the owner credential (only the owner can read and clear bytes outside the per-user policies). From `/Users/kyle/platform/apps/deadwax-api`:

   ```sh
   DATABASE_URL="postgresql://deadwaxclub_owner:$(python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(open(sys.argv[1]).read().strip(), safe=""))' ../../projects/deadwaxclub/owner-password)@postgres:5432/deadwaxclub" \
     docker compose exec -T -e DATABASE_URL deadwax-api bun scripts/move-covers-to-storage.ts
   ```

   `-e DATABASE_URL` passes the value from the shell environment, so the password is not on a command line. The script moves covers in small batches: it writes each object, reads it back and compares SHA-256 and size, and only then clears `bytes`. It prints counts only, is safe to re-run, and exits non-zero if any cover failed.

After step 4, roll forward rather than back: an image from before this change serves only covers that still have `bytes`, so moved covers would return 404 (the app falls back to Discogs).
