// Smoke test on the real LCC2 scenes in examples/models/<name>/meta.lcc2.
// The models are not part of the repository; without them the test is skipped.
// SOG scenes are decoded with the real @jsquash/webp decoder.

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { LCC2Loader } from '../../src/LCC2Loader.js';
import { installProgressEvent, startFixtureServer } from './helpers.js';

installProgressEvent();

const ROOT = fileURLToPath( new URL( '../../', import.meta.url ) );
const MODELS = 'examples/models';
const JSQUASH = new URL( '../../node_modules/@jsquash/webp/', import.meta.url );

const scenes = existsSync( ROOT + MODELS )
	? readdirSync( ROOT + MODELS ).filter( ( name ) => existsSync( `${ ROOT }${ MODELS }/${ name }/meta.lcc2` ) )
	: [];

let server;
let webpDecoderPath;

before( async () => {

	if ( scenes.length === 0 ) return;

	server = await startFixtureServer( { root: ROOT } );

	// In Node, jsquash cannot fetch its wasm from a file URL, so compile it here.
	// The loader imports the same module URL later and gets this initialized instance.
	webpDecoderPath = new URL( 'decode.js', JSQUASH ).href;
	const module = await import( webpDecoderPath );
	await module.init( await WebAssembly.compile( await readFile( new URL( 'codec/dec/webp_dec.wasm', JSQUASH ) ) ) );

} );

after( () => server?.close() );

describe( 'real LCC2 scenes', { skip: scenes.length === 0 ? `no scenes in ${ MODELS }` : false }, () => {

	for ( const name of scenes ) {

		it( `${ name }: lowest LOD level matches meta.lcc2 and has valid values`, async () => {

			const meta = JSON.parse( readFileSync( `${ ROOT }${ MODELS }/${ name }/meta.lcc2`, 'utf8' ) );
			const lodSplats = meta.lodSplats ?? [ ...meta.lod_3dgs_info ].reverse();

			const loader = new LCC2Loader().setWebPDecoderPath( webpDecoderPath );
			loader.maxPoints = 0; // no level fits, so the least detailed one is loaded
			const geometry = await loader.loadAsync( `${ server.baseUrl }/${ MODELS }/${ name }/meta.lcc2` );

			const count = geometry.getAttribute( 'position' ).count;
			assert.equal( count, lodSplats[ lodSplats.length - 1 ], 'splat count' );

			const position = geometry.getAttribute( 'position' ).array;
			const covariance = geometry.getAttribute( 'covariance' ).array;
			const color = geometry.getAttribute( 'color' ).array;

			assert.ok( position.every( Number.isFinite ), 'positions are finite' );
			assert.ok( covariance.every( Number.isFinite ), 'covariances are finite' );

			let visible = 0;

			for ( let i = 0; i < count; i ++ ) {

				const c = i * 6;
				// Diagonal of a covariance matrix: xx, yy, zz.
				if ( covariance[ c ] < 0 || covariance[ c + 3 ] < 0 || covariance[ c + 5 ] < 0 ) assert.fail( `splat ${ i } has a negative variance` );
				if ( color[ i * 4 + 3 ] > 0 ) visible ++;

			}

			assert.ok( visible > count * 0.5, `most splats are not fully transparent (${ visible } / ${ count })` );

			const sphere = geometry.boundingSphere;
			assert.ok( Number.isFinite( sphere.radius ) && sphere.radius > 0, 'bounding sphere' );

		} );

	}

} );
