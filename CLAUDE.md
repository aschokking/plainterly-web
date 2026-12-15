# plainterly-web

Browser app that converts an image into a 2-color 3D printable bookmark using a
heightmap approach. Targets the Bambu X1C with AMS (2 filaments: dark base + light
surface), but the STL works in any slicer. Used by students at
https://plainterly.rovingcog.com.

Pipeline: fit (cover crops / contain letterboxes dark) -> color mixer to gray -> percentile
stretch on real content only -> tone curve (content only) -> letterbox -> gaussian blur -> mid-gray contrast ->
posterize into Beer-Lambert-spaced layer counts -> watertight mesh -> STL / 3MF.

## Commands

```bash
npm run dev     # http://localhost:8000
npm test        # run after touching site/core.js
python3 tools/make_web_settings.py   # after editing tools/project_settings_template.json
```

## Architecture

Everything runs client-side: no dependencies, no bundler, classic `<script>` tags
(not ES modules, not fetch) so it also works when opened straight from disk.

- **core.js is a port of the CLI** (`bookmark_heightmap.py` in
  github.com/aschokking/plainterly). Defaults, bin derivation (including Python's
  round-half-to-even, see `pyRound`), and the processing order should match it.
  core.js is pure (no DOM) so `test/test_core.js` can run under Node.
- **Color mixer (web only, not in the CLI).** `mixGray` = ITU-R 601 luma plus a
  per-hue adjustment: 8 hue families (`HUE_BANDS`, -100..100), interpolated linearly
  around the hue circle and scaled by chroma (max - min) * `MIX_STRENGTH`, so grays
  never move. Presets (`MIX_PRESETS`) mimic B&W photography filters. With every
  slider at 0 it's exactly the CLI's grayscale. `fitSource` keeps RGB so the mix can
  change without refitting; the click-to-pick uses `bandFor`.
- **Tone curve (web only).** `opts.curve` is a list of [input, output] points with
  fixed-x end points; `curveLut` interpolates with monotone cubic (Fritsch-Carlson)
  so the curve never overshoots its points. Applied right after the percentile
  stretch, on picture content only (so letterbox bars stay level 0). The editor is
  `site/curve-editor.js`; behind the curve it draws `hist` (from `buildHeightmap`,
  taken before the curve) and a strip of which printed tone each output value
  becomes (`toneAt` in app.js, which mirrors contrast + posterize + invert).
- **No OpenSCAD.** `buildMesh` writes the solid directly: a triangulated grid of pixel
  centers on top (same piecewise-linear slopes as `surface()`), a flat bottom, side
  walls, and a true round tassel hole made by removing a block of grid cells and
  zipping the block's border to a 64-gon. Top z = `base + layers * layer` exactly, so
  level 0 sits flush on the base (no 0.002mm sliver). Run `npm test`
  after touching it; it checks every edge is shared by exactly two consistently-wound
  triangles.
- **3MF.** Same Bambu package as the CLI, zipped with a tiny in-file writer using the
  browser's `CompressionStream('deflate-raw')`. Unlike the CLI it also overrides
  `layer_height`, `initial_layer_print_height` (= layer, so the swap lands on a
  layer boundary) and `filament_colour` from the UI.
- **Image resize** uses repeated canvas halving + `imageSmoothingQuality='high'`
  rather than Lanczos, and doesn't round to uint8 between steps, so heightmaps can
  differ from the CLI by a pixel at band edges. Transparent pixels read as white.
- **Print preview** colors each tone with the Beer-Lambert model
  (`dark + (light - dark) * (1 - exp(-d / tau))`) plus optional slope shading.

## Deploy

- Push to `main` -> GitHub Actions runs tests, then `sst deploy --stage production`
  (S3 + CloudFront, us-west-2). Auth is OIDC via IAM role
  `github-actions-plainterly-web` (trusts only this repo's `main`).
- Pinned SST: use `./node_modules/.bin/sst`, not `npx sst` (which may pull latest).
  Locally use `AWS_PROFILE=personal`.
- `sst.config.ts` overrides SST's default cache headers: the default marks non-HTML
  files immutable for a year, which would strand students on stale `app.js`
  because our filenames aren't content-hashed. Keep the override unless you add hashing.
- Domain: `plainterly.rovingcog.com`, wildcard cert `*.rovingcog.com` in ACM
  us-east-1, `dns: false` -- the DNS record is a manual CNAME at Namecheap pointing
  at the CloudFront domain.
- School networks only allow rovingcog.com, so student-facing URLs must be on it.

## Design notes

### Why variable thickness, not constant
An earlier iteration tried a constant-thickness model where light filament occupied
the top of the bookmark with a contoured underside, and dark filled below. That
forced a per-XY filament transition on every layer above the base, meaning
N filament swaps and a purge tower per swap. Variable thickness gets the same
visual result with **one** filament change at z=base_thickness; the "tonal levels"
emerge from how many light layers physically stack at each point. The cost is a
slightly bumpy top surface (max ~0.6mm relief at default settings), which is
acceptable -- and arguably part of the look.

### Level 0 has no light filament
The darkest tonal band is bare dark base, no light layers above. `buildMesh` puts
level-0 vertices exactly at `z = base`, so those areas print as exposed dark
filament. This is intentional -- adding a "minimum light layer everywhere" would
wash out the dark regions.

### Print physics: the painterly look
- `px_per_mm = 3` gives ~150 DPI effective resolution, plenty for FDM. Going
  higher doesn't improve print quality and bloats the heightmap PNG.
- The top surface is a triangulated grid through pixel centers (as OpenSCAD's
  `surface()` did), so tone changes become smooth slopes between tonal levels rather than sharp staircase steps.
  This is the source of the "painterly" quality -- preserve this behavior, don't
  try to snap to sharp level boundaries in the mesh.
- Light filament is somewhat translucent, so stacking more layers reads as
  brighter against the dark substrate. This is what makes the multi-tone look
  work with only 2 filaments.

### Tonal bin spacing: the Beer-Lambert model
Translucent light filament over a dark substrate behaves like any absorbing
medium: perceived brightness asymptotes toward an "infinite stack" maximum as
layer count grows, with diminishing returns. The model:

```
L(d) = L_max * (1 - exp(-d / tau))
```

where `tau` (*Opacity length*) is the filament's characteristic opacity length --
roughly the thickness at which you reach 63% of asymptotic brightness. To get
N **perceptually even** tonal steps from black to (s * L_max), invert:

```
d_i = -tau * ln(1 - s * i / (N - 1))
```

then snap each `d_i` to the nearest layer height. With defaults `tau=0.30`,
`s=0.88`, 6 tones, `layer=0.08` this produces `[0, 1, 2, 3, 5, 8]` -- tight
single-layer steps in the dark/mid range, expanding to an 8-layer top so the
brightest band is fully opaque against the dark base.

A purely linear mapping (e.g. `0,1,2,3,4,5`) tops out at only 0.4mm of light
filament -- usually not opaque enough, so the top two bands look identical.
That's the symptom that the model is solving.

### Calibrating opacity-mm
The default `opacity length 0.30` works well for typical white PLA on a black
substrate, but `tau` varies per filament (silk vs matte vs translucent, white
vs ivory vs beige). To dial it in for a specific filament pair:

1. **Print a linear baseline.** Click **Load calibration strip** under Advanced
   (custom layer counts `0,1,2,3,4,5,6,7` on an 8-band gradient). This gives you a
   reference strip with one band per layer count.
2. **Photograph under controlled lighting.** Diffuse, even illumination on a
   neutral background. A phone camera in a well-lit room is fine; just keep
   exposure locked. Avoid glossy reflections.
3. **Measure mean brightness per band.** Use any image editor's color picker
   or `np.mean()` on a cropped region. Record `(layer_count_i, brightness_i)`
   pairs. Normalize so `brightness_0 = 0` (bare dark base) and the brightest
   band approximates `L_max`.
4. **Fit `tau`.** Either:
   - **Quick estimate:** find the layer count `n*` where brightness reaches
     ~63% of the maximum band's brightness. Then `tau ≈ n* * layer_height`.
   - **Least-squares fit:** `scipy.optimize.curve_fit` of
     `L(d) = L_max * (1 - exp(-d/tau))` against the measured points. More
     accurate, especially if your print didn't actually hit asymptote.
5. **Sanity check.** If the top two bands of your linear baseline look
   identical, your true `tau` is **smaller** than the layer spacing implies
   -- decrease it. If brightness scales nearly linearly with layer count
   across the full range (no diminishing returns), `tau` is **larger** than
   your max thickness -- raise *Max saturation*, add more *Tones*,
   or accept that this filament is too translucent for clean
   posterization.

For most users, just trying the defaults on a real image first is the right
move; only calibrate if the result looks off.

### Hardware specifics
- The hole punch (4mm diameter, 7mm from top edge) matches standard bookmark
  hardware. Constants in `site/core.js`; the hole can be toggled off in the UI.
- *Invert* exists for users who want to run the filament assignment in reverse
  (light base, dark surface). Less common but valid aesthetic choice.
