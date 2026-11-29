# 3D model viewer

FileDeck shows 3D models in the preview pane. Select a model file, or double-click it, press Enter on it, or choose "View 3D" in its menu. The viewer is part of the file panel, never a separate page. A model larger than 24 MiB waits for a click on "View 3D" before it downloads.

Controls: drag to turn, scroll to zoom, Shift and drag to move, arrow keys when the view has focus. The bar has Wireframe, Grid, Fit and Full screen. The line under the view gives the triangle and vertex counts, the number of meshes and the size of the bounding box. Colours follow the theme menu.

## Formats

| Extension | How it opens |
|---|---|
| `glb`, `gltf` | In the browser (three.js GLTFLoader; Draco, KTX2 and meshopt compression are not supported, because their decoders are WebAssembly, which the content security policy does not allow). A `.gltf` finds its `.bin` and textures next to it. |
| `fbx`, `obj`, `stl`, `ply`, `3mf`, `dae`, `3ds`, `usdz` | In the browser. An `.obj` reads its `.mtl` (named by `mtllib`) and textures from the same folder. A `.ply` without faces is shown as a point cloud. |
| `usd`, `usda`, `usdc` | The server converts the file to GLB. With no converter, the browser tries its own USD reader, which covers part of the format. |
| `blend`, `uasset` | The server converts the file to GLB. With no converter, the panel says "conversion not available for .blend" (or `.uasset`). |

Every file the viewer needs (the model, its materials and textures) is read through the ordinary file read route of the node or source. A file that the signed-in account may not read does not render. A model path that points outside the folder, or an absolute URL inside a model, is not fetched.

## Server conversion

`GET /api/fs/model?path=...` answers a GLB for the four converted families. Nothing is installed by FileDeck for this. A converter has to be on the host (the image has none):

- Blender (`FILEDECK_BLENDER`, default `blender` found on `PATH`) converts USD, USDA, USDC and `.blend` files. It runs with `--background --factory-startup --disable-autoexec`.
- `FILEDECK_UASSET_CONVERTER` names a program that is called as `<program> <input.uasset> <output.glb>`. Unset, `.uasset` files have no conversion.

Each conversion is limited and cached:

| Variable | Default | Meaning |
|---|---|---|
| `FILEDECK_MODEL_MAX_INPUT` | 256 MiB | the largest source file; the byte count is checked while the file is copied |
| `FILEDECK_MODEL_MAX_OUTPUT` | 128 MiB | the largest GLB; the converter is stopped when its output passes this |
| `FILEDECK_MODEL_TIMEOUT_MS` | 60000 | the converter is killed after this time (504) |
| `FILEDECK_MODEL_CONCURRENCY` | 1 | conversions that run at once; 8 more may wait, then the answer is 429 |
| `FILEDECK_MODEL_CACHE_MAX` | 512 MiB | converted files kept; the least recently used go first |

The converter runs at the lowest CPU priority, in a private work folder that holds only a copy of the input, with an empty environment and through the sandbox launcher (Landlock, as user 65534 when the agent is root). The cache is the `models` folder inside `FILEDECK_THUMB_DIR`; with sign-in on, each account has its own, within its share of the thumbnail limit. A new file version (path, time or size) is converted again.

## Network sources

The same route is on every network source. The source supplies a reader (`backend.read`), and the conversion and the viewer do the rest, so a source that is added later (an object store) needs no viewer change.
