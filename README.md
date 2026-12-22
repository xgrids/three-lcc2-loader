# three-lcc2-loader

A [three.js](https://threejs.org/) loader for XGrids [LCC2](https://github.com/xgrids/LCC2Whitepaper)
Gaussian splat scenes. It decodes an LCC2 scene into the `BufferGeometry` used by
three.js' `GaussianSplat` addon.

- Reads `meta.lcc2`, picks the most detailed LOD level within `maxPoints`, downloads
  that level's chunks in parallel and merges them into one geometry.
- Contains no WebP binaries. SOG textures are decoded with
  [`@jsquash/webp`](https://github.com/jamsinclair/jSquash/tree/main/packages/webp),
  loaded on demand, or with a decoder you provide.

## Usage

The loader is the single file `src/LCC2Loader.js`. Copy it into your project. It
imports `three` and `three/addons/...` by bare module name, so they resolve to the
same three.js copy as the rest of the page, either through your bundler or an
import map. It was tested with three.js 0.187.0. It relies on
`three/addons/utils/GaussianSplatUtils.js`, whose API may change between
three.js releases.

```js
import * as THREE from 'three/webgpu';
import { GaussianSplat } from 'three/addons/objects/GaussianSplat.js';
import { LCC2Loader } from './LCC2Loader.js';

const loader = new LCC2Loader();
loader.maxPoints = 2000000; // optional, default 5000000

const geometry = await loader.loadAsync( './models/mountain/meta.lcc2' );
scene.add( new GaussianSplat( geometry ) );
```

### Without a bundler

Map `three` and `three/addons/` in the page's import map. Two copies of three on
one page break `GaussianSplat`, so every module must resolve `three` through the
same map. `examples/index.html` shows the full setup.

```html
<script type="importmap">
{
	"imports": {
		"three": "https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.webgpu.js",
		"three/webgpu": "https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.webgpu.js",
		"three/tsl": "https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.tsl.js",
		"three/addons/": "https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/"
	}
}
</script>
```

## WebP decoder

SOG textures hold quantized data, not pictures, so they must be decoded without
premultiplied alpha or color conversion. Browser image decoding (canvas,
`createImageBitmap`) can't guarantee that, so the loader uses libwebp compiled to
WebAssembly. There are three ways to provide it.

**1. Default: load from the CDN.** The first SOG chunk triggers
`import( 'https://cdn.jsdelivr.net/npm/@jsquash/webp@1.5.0/decode.js' )`, which then
fetches `webp_dec.wasm` (about 138 KB) from the same directory. The module is
loaded once per page. Scenes with only `.spz` chunks never load it.

**2. Host it yourself** (offline use, strict CSP, no third-party CDN). Copy
`decode.js`, `utils.js`, `codec/dec/webp_dec.js` and `codec/dec/webp_dec.wasm` from
`@jsquash/webp@1.5.0`, keeping their relative layout, and point the loader at
`decode.js`:

```js
loader.setWebPDecoderPath( new URL( '/vendor/jsquash-webp/decode.js', location.href ).href );
```

`import()` resolves relative paths against the loader module's URL rather than the
page, so pass an absolute URL. Any module whose default export has the signature
`decode( buffer: ArrayBuffer ): Promise<ImageData>` works.

**3. Inject a decoder.** This suits bundlers or a decoder you already have. With
`@jsquash/webp` (`npm install @jsquash/webp@1.5.0`):

```js
import decode from '@jsquash/webp/decode.js';

loader.setWebPDecoder( {
	async decode( bytes ) { // Uint8Array

		const image = await decode( bytes.slice().buffer );
		return { rgba: new Uint8Array( image.data.buffer ), width: image.width, height: image.height };

	}
} );
```

`decode()` must return non-premultiplied RGBA8 pixels without color space
conversion. Calling `setWebPDecoder( null )` switches back to the module set with `setWebPDecoderPath()`.

If the decoder module can't be loaded (network, CSP, wrong path), loading fails
with `LCC2Loader: Failed to load WebP decoder from "<path>".`, and the original
error is in `error.cause`. A later `load()` retries.

## API

`LCC2Loader` extends `THREE.Loader` and supports `path`, `resourcePath`,
`requestHeader`, `withCredentials` and a `LoadingManager`.

| Member | Default | Description |
|---|---|---|
| `maxPoints` | `5000000` | The most detailed LOD level with at most this many splats is loaded. If no level fits, the least detailed one is used. |
| `setWebPDecoder( decoder )` | `null` | Injects a WebP decoder. `null` switches back to loading the module from the decoder path. Throws if `decoder` has no `decode()` method. Returns `this`. |
| `setWebPDecoderPath( path )` | jsDelivr `@jsquash/webp@1.5.0/decode.js` | URL of the decoder module loaded on demand when no decoder is injected. Returns `this`. |
| `load( url, onLoad, onProgress, onError )` / `loadAsync( url )` | | Loads `meta.lcc2` and returns the splat `BufferGeometry`. |

## Development

```sh
npm install
npm run dev       # static server; open /examples/
npm test          # ESLint (three.js MDCS rules) + unit tests
```

- `examples/index.html` is the demo. It shows the two scenes in `examples/models/`
  (`mountain` and `light_shop`, both SOG). `?maxPoints=N` sets the maximum number
  of splats to load.
- `npm test` also loads the least detailed LOD level of every scene in
  `examples/models/` and checks the decoded values.
- `src/LCC2Loader.js` follows the three.js addon conventions. To move it into the
  three.js repository, copy it to `examples/jsm/loaders/` and change the three
  `three/addons/...` imports back to relative paths.
