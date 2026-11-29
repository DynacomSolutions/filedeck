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

`GET /api/fs/model?path=...` answers a GLB for the four converted families. **It is off by default**: set `FILEDECK_MODEL_CONVERT=1` to turn it on. No converter is installed in the image, and FileDeck installs none. Until one is on the host the panel says "conversion not available for .blend" (HTTP 501).

A converter has to be on the host:

- Blender (`FILEDECK_BLENDER`, default `blender` found on `PATH`) converts USD, USDA, USDC and `.blend` files. It runs with `--background --factory-startup --disable-autoexec`, and `--offline-mode` on Blender 4.2 and later. A `.blend` is opened with `use_scripts=False, load_ui=False`.
- `FILEDECK_UASSET_CONVERTER` names a program that is called as `<program> <input.uasset> <output.glb>`. Unset, `.uasset` files have no conversion.

A conversion never runs without the sandbox. When Landlock is not usable (`FILEDECK_SANDBOX` is not `require` or `auto` with Landlock), the answer is 501 "conversion needs the sandbox", and one line is logged at start.

Each conversion is limited and cached:

| Variable | Default | Meaning |
|---|---|---|
| `FILEDECK_MODEL_CONVERT` | off | `1` turns server conversion on |
| `FILEDECK_MODEL_MAX_INPUT` | 256 MiB | the largest source file; the byte count is checked while the file is copied |
| `FILEDECK_MODEL_MAX_OUTPUT` | 128 MiB | the largest GLB; also the largest single file (RLIMIT_FSIZE, in 512-byte units, so a shell that counts in 1 KiB units allows up to twice this) |
| `FILEDECK_MODEL_MAX_WORK` | 512 MiB | the most the work folder may hold in all; the converter is stopped beyond it |
| `FILEDECK_MODEL_MAX_MEMORY` | 4 GiB | address space of the converter (RLIMIT_AS). Blender may need more: raise it when a real run fails |
| `FILEDECK_MODEL_TIMEOUT_MS` | 60000 | the converter and everything it started (one process group) are killed after this time (504) |
| `FILEDECK_MODEL_CONCURRENCY` | 1 | conversions that run at once in one process; 8 more may wait, then the answer is 429 |
| `FILEDECK_MODEL_HOST_SLOTS` | 1 | conversions that run at once on the whole machine, over the agent and all its workers (lock files in `<FILEDECK_THUMB_DIR>/models/locks`); another one gets 429 |
| `FILEDECK_MODEL_CACHE_MAX` | 512 MiB | converted files kept; the least recently used go first |

The converter runs at the lowest CPU priority, in a private work folder that holds only a copy of the input, with an empty environment, through the sandbox launcher (Landlock, as user 65534 when the agent is root), with its memory, file size and CPU time limited. The cache is the `models` folder inside `FILEDECK_THUMB_DIR`. It is opened without following a link, must belong to the agent and not be writable by others, and is made 0711 (passable, not listable) when the agent is root. When it is not usable, nothing is cached, the work folder is a private folder made in the temporary folder (the temporary folder itself is never changed), and the cache is tried again after a minute. A new file version (path, inode, modification time, change time or size) is converted again; a source with no modification time is never cached.

With sign-in on, each account has its own models folder inside its thumbnail folder, bounded by the same share as its thumbnails (`FILEDECK_THUMB_CACHE_MAX` divided by twice `FILEDECK_MAX_WORKERS`). That share applies to each of the two caches, so an account may hold up to twice the share in all (thumbnails and models).

### Known follow-ups

- The converter runs as user 65534 when the agent is root. A user only for converters, with no other use, would be tighter.
- No real Blender has run under Landlock yet. Before conversion is called working, one real Blender run (USD and `.blend`) must pass under the sandbox with the toolset, and the memory limit must be tuned from it.

## Network sources

The same route is on every network source. The source supplies a reader (`backend.read`), and the conversion and the viewer do the rest, so a source that is added later (an object store) needs no viewer change.
