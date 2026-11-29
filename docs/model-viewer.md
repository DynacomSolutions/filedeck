# 3D model viewer

FileDeck shows 3D models in the preview pane. Select a model file, or double-click it, press Enter on it, or choose "View 3D" in its menu. The viewer is part of the file panel, never a separate page. A model larger than 24 MiB waits for a click on "View 3D" before it downloads.

Controls: drag to turn, scroll to zoom, Shift and drag to move, arrow keys when the view has focus. The bar has Wireframe, Grid, Fit and Full screen. The line under the view gives the triangle and vertex counts, the number of meshes and the size of the bounding box. Colours follow the theme menu. three.js and each format reader load only when a model is opened.

## Formats

| Extension | How it opens |
|---|---|
| `glb`, `gltf` | In the browser (three.js GLTFLoader). Draco, KTX2 and meshopt compression are not supported, because their decoders are WebAssembly, which the content security policy does not allow. A `.gltf` finds its `.bin` and textures next to it. |
| `fbx`, `obj`, `stl`, `ply`, `3mf`, `dae`, `3ds`, `usdz` | In the browser. An `.obj` reads its `.mtl` (named by `mtllib`) and textures from the same folder. A `.ply` without faces is shown as a point cloud. |
| `usd`, `usda`, `usdc`, `blend`, `uasset` | Not yet. The panel says "This format needs server conversion, which is not available yet." |

Every file the viewer needs (the model, its materials and textures) is read through the ordinary file read route (`/api/fs/read`) of the node or source. A file that the signed-in account may not read does not render. The loaders may fetch only a file next to the model (a relative path that stays inside the root), a `blob:` or `data:` URL made from bytes they already hold, and the model's own URL. Any other URL inside a model (an absolute `https://` address, a same-origin `/api` path, a `file:` address) is replaced by an empty file.

## Network sources

The viewer reads through the same file read route on every node and network source, so an object store source (row 34.241) needs no viewer change.

## Server conversion: not in this version

There is no server route and no converter program in FileDeck. Conversion of USD, Blender and Unreal files to GLB is a separate row. A first attempt was removed after review, because it ran a program as root on the agent without a design that holds. The design notes for the follow-up are in the pull request that removed it (#354). In short:

- Run the converter through a broker or a user that exists only for converters, never as the agent's root.
- Read the output with `O_NOFOLLOW` from a descriptor-held work folder.
- Use real `flock` locks (or a broker) for the one-conversion-at-a-time rule across the agent and its workers, in a folder that other users cannot fill, and set hard resource limits (hard `RLIMIT_AS`, `RLIMIT_FSIZE`, `RLIMIT_CPU`, a cgroup).
- Run one real Blender (USD and `.blend`) under Landlock with the toolset before conversion is called working.
