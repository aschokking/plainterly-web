# plainterly-web

Turn any picture into a two-color 3D-printable bookmark with a painterly, posterized
look — entirely in the browser. **Live at https://plainterly.rovingcog.com**

Pick a picture, tweak the sliders, and download a `.3mf` for Bambu Studio with the
filament change already set (or an STL for any slicer). Nothing to install, and the
picture never leaves your computer.

This is the browser rewrite of [plainterly](https://github.com/aschokking/plainterly),
the original Python + OpenSCAD command-line tool.

## How it works

The bookmark prints as one body with **one** filament change. A dark base prints
first; at `z = base thickness` the printer swaps to a light filament, and from there
the thickness varies with the picture: brighter spots get more light layers. Light
filament is slightly translucent, so more layers hide more of the dark base and look
lighter. A few tonal bands (4–8) at 0.08 mm layers is enough for a convincing picture.

## Print it (Bambu Studio)

1. Open the downloaded `.3mf` in Bambu Studio.
2. Filament 1 = dark, filament 2 = light.
3. Slice. The color change marker is already on the layer slider.
4. Supports off.

Other slicers: load the STL, set layer height (and first-layer height) to match the
page, and add a filament change or pause at the layer number the page shows.

## Develop

No build step: `site/` is plain HTML/JS, served as-is. It even works from `file://`.

```bash
npm run dev     # serves site/ at http://localhost:8000
npm test        # node test/test_core.js
```

```
site/
  index.html              page + CSS
  app.js                  UI wiring, previews, downloads
  curve-editor.js         tone curve editor widget
  core.js                 image pipeline, mesh, STL, 3MF, zip (pure, runs in Node too)
  project_settings.js     generated; see tools/
test/test_core.js         bins match the CLI, meshes are watertight, zip is valid
tools/
  make_web_settings.py    regenerates site/project_settings.js from the template
  project_settings_template.json   Bambu project settings baked into the 3MF
sst.config.ts             AWS deploy (S3 + CloudFront)
```

## Deploy

Pushing to `main` runs the tests and deploys with [SST](https://sst.dev) to S3 +
CloudFront (`.github/workflows/deploy.yml`). GitHub Actions signs into AWS via OIDC
using the `github-actions-plainterly-web` IAM role, so there are no stored secrets.
Pull requests run the tests only.

Manual deploy:

```bash
nvm use && npm ci
AWS_PROFILE=personal ./node_modules/.bin/sst deploy --stage production
```

`plainterly.rovingcog.com` uses the `*.rovingcog.com` wildcard certificate in ACM
(us-east-1). DNS lives at Namecheap: a CNAME from `plainterly` to the CloudFront
domain SST prints. Non-production stages (`--stage dev`) get a bare `*.cloudfront.net`
URL with no DNS needed.

## Calibrating for your filament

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

## License

CC BY-NC-SA 4.0 — see [LICENSE](LICENSE).
