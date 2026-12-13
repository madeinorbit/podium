import { defineConfig } from 'tsup'

export default defineConfig({
  /**
   * `src/update/refusal.ts` is its own entry so a BROWSER bundle can reach the
   * refusal table without the barrel (POD-2241). apps/web loads the update
   * engine behind a lazy boundary that POD-2190 split out to keep 99 KB off the
   * first paint; importing the barrel there took that chunk's cold import from
   * ~250 ms to ~3 s, which `updates-context.test.tsx` caught by timing out. The
   * table imports nothing, so as its own entry it costs the chunk one module.
   *
   * `src/update/dev-version.ts` is an entry for the same reason (POD-2502): the
   * update chunk asks `isDevChannelVersion` whether a target names a dev build,
   * and that is a VALUE. Its only import is `./version-order`, which imports
   * nothing — two modules through the leaf, the whole wire schema through the
   * barrel.
   *
   * `src/command-status/index.ts` (POD-8015) is what a person reads about a machine command:
   * the web app and the phone draw it on their first paint, without the wire schema.
   *
   * `src/server-locate.ts` (POD-5921) is the locate proof every client checks;
   * it is its own entry and NOT in the barrel, so the follower — loaded lazily
   * by the web app — never lands in the startup bundle through it.
   */
  entry: [
    'src/index.ts',
    'src/command-status/index.ts',
    'src/daemon.ts',
    'src/server-locate.ts',
    'src/update/dev-version.ts',
    'src/update/refusal.ts',
  ],
  format: ['esm'],
  clean: true,
  sourcemap: true,
  treeshake: true,
})
