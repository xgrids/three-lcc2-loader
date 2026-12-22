// Unit tests for LCC2Loader. They exercise the private helpers (meta parsing,
// trailing comma removal, LOD selection) through the public load() path, so
// the module only exports LCC2Loader.

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { gzipSync, strToU8, zipSync } from 'three/addons/libs/fflate.module.js';
import { LCC2Loader } from '../../src/LCC2Loader.js';
import { createFakeWebPDecoder, fakeWebP, installProgressEvent, startFixtureServer } from './helpers.js';

installProgressEvent();

// --- In-memory HTTP server ---

let server;
let baseUrl;

before( async () => {

	server = await startFixtureServer();
	baseUrl = server.baseUrl;

} );

after( () => server.close() );

const addFixture = ( entries ) => server.addFixture( entries );
const requestsUnder = ( dir ) => server.requestsUnder( dir );

// --- Fixture builders ---

// SOG v2 chunk where every splat sits at x = y = z = position.
function createSogChunk( count, position, { textureWidth = count } = {} ) {

	const m = Math.log( position + 1 ); // logTransform( position )

	const meta = {
		version: 2,
		count,
		means: { mins: [ m, m, m ], maxs: [ m, m, m ], files: [ 'means_l.webp', 'means_u.webp' ] },
		scales: { codebook: [ 0 ], files: [ 'scales.webp' ] },
		quats: { files: [ 'quats.webp' ] },
		sh0: { codebook: [ 0 ], files: [ 'sh0.webp' ] }
	};

	return zipSync( {
		'meta.json': strToU8( JSON.stringify( meta ) ),
		'means_l.webp': fakeWebP( textureWidth, 1, [ 0, 0, 0, 255 ] ),
		'means_u.webp': fakeWebP( textureWidth, 1, [ 0, 0, 0, 255 ] ),
		'scales.webp': fakeWebP( textureWidth, 1, [ 0, 0, 0, 255 ] ),
		'quats.webp': fakeWebP( textureWidth, 1, [ 128, 128, 128, 252 ] ),
		'sh0.webp': fakeWebP( textureWidth, 1, [ 0, 0, 0, 200 ] )
	} );

}

// gzip-wrapped SPZ v2 chunk where every splat sits at x = y = z = position.
function createSpzChunk( count, position ) {

	const fractionalBits = 12;
	const size = 16 + count * ( 9 + 1 + 3 + 3 + 3 );
	const bytes = new Uint8Array( size );
	const view = new DataView( bytes.buffer );
	view.setUint32( 0, 0x5053474e, true );
	view.setUint32( 4, 2, true );
	view.setUint32( 8, count, true );
	view.setUint8( 12, 0 );
	view.setUint8( 13, fractionalBits );

	const fixed = Math.round( position * ( 1 << fractionalBits ) );
	let off = 16;

	for ( let i = 0; i < count * 3; i ++ ) {

		bytes[ off ++ ] = fixed & 0xff;
		bytes[ off ++ ] = ( fixed >> 8 ) & 0xff;
		bytes[ off ++ ] = ( fixed >> 16 ) & 0xff;

	}

	bytes.fill( 255, off, off + count ); // alphas
	off += count;
	bytes.fill( 128, off, off + count * 3 ); // colors
	off += count * 3;
	bytes.fill( 160, off, off + count * 3 ); // scales
	off += count * 3;
	bytes.fill( 128, off, off + count * 3 ); // rotations

	return gzipSync( bytes );

}

function leaf( id, name, count, start = 0 ) {

	return { id, childNum: 0, data: { '3dgs': { name, start, count } } };

}

// Three LOD levels. The root children (depth 1) are the lowest detail level.
// level 2: file 0 (1 splat), level 1: file 1 (2 splats), level 0: file 2 (4 splats, two nodes).
function createLodTree() {

	return {
		id: '0',
		childNum: 1,
		child: {
			0: {
				id: '0_0',
				childNum: 1,
				data: { '3dgs': { name: 0, start: 0, count: 1 } },
				child: {
					0: {
						id: '0_0_0',
						childNum: 2,
						data: { '3dgs': { name: 1, start: 0, count: 2 } },
						child: {
							0: leaf( '0_0_0_0', 2, 2, 0 ),
							1: leaf( '0_0_0_1', 2, 2, 2 )
						}
					}
				}
			}
		}
	};

}

function createLodFixture( splatType = '.sog' ) {

	const ext = splatType === '.spz' ? 'spz' : 'sog';
	const build = splatType === '.spz' ? createSpzChunk : createSogChunk;
	const splatFiles = [ `data/3dgs/l2.${ ext }`, `data/3dgs/l1.${ ext }`, `data/3dgs/l0.${ ext }` ];
	const root = { ...createLodTree(), splatFiles };

	const meta = { totalSplats: 7, lodSplats: [ 4, 2, 1 ], totalLevels: 3, root };
	if ( splatType === '.spz' ) meta.splatType = '.spz';

	return addFixture( {
		'meta.lcc2': JSON.stringify( meta ),
		[ splatFiles[ 0 ] ]: build( 1, 2 ),
		[ splatFiles[ 1 ] ]: build( 2, 1 ),
		[ splatFiles[ 2 ] ]: build( 4, 0 )
	} );

}

function positionsOf( geometry ) {

	return Array.from( geometry.getAttribute( 'position' ).array, ( v ) => Math.round( v * 1000 ) / 1000 );

}

// --- Tests ---

describe( 'LCC2Loader API', () => {

	it( 'declares its fields in the constructor', () => {

		const loader = new LCC2Loader();
		assert.equal( loader.maxPoints, 5000000 );
		assert.equal( loader.webpDecoder, null );
		assert.equal( loader.webpDecoderPath, 'https://cdn.jsdelivr.net/npm/@jsquash/webp@1.5.0/decode.js' );

	} );

	it( 'setWebPDecoder() rejects objects without decode()', () => {

		const loader = new LCC2Loader();
		const message = /^Error: LCC2Loader: WebP decoder must implement decode\( bytes \)\.$/;
		assert.throws( () => loader.setWebPDecoder( {} ), message );
		assert.throws( () => loader.setWebPDecoder( { decode: 1 } ), message );
		assert.throws( () => loader.setWebPDecoder( undefined ), message );
		assert.equal( loader.webpDecoder, null );

	} );

	it( 'setters return this and setWebPDecoder( null ) resets the decoder', () => {

		const loader = new LCC2Loader();
		const decoder = createFakeWebPDecoder();
		assert.equal( loader.setWebPDecoder( decoder ), loader );
		assert.equal( loader.webpDecoder, decoder );
		assert.equal( loader.setWebPDecoder( null ), loader );
		assert.equal( loader.webpDecoder, null );
		assert.equal( loader.setWebPDecoderPath( '/vendor/decode.js' ), loader );
		assert.equal( loader.webpDecoderPath, '/vendor/decode.js' );

	} );

} );

describe( 'meta.lcc2 parsing', () => {

	it( 'loads standard JSON with the default .sog splatType', async () => {

		const dir = createLodFixture();
		const decoder = createFakeWebPDecoder();
		const geometry = await new LCC2Loader().setWebPDecoder( decoder ).loadAsync( baseUrl + dir + 'meta.lcc2' );

		assert.equal( geometry.getAttribute( 'position' ).count, 4 );
		assert.deepEqual( positionsOf( geometry ), new Array( 12 ).fill( 0 ) );
		assert.equal( decoder.calls, 5 ); // one chunk file, five textures
		assert.deepEqual( Array.from( geometry.getAttribute( 'color' ).array.subarray( 0, 4 ) ), [ 128, 128, 128, 200 ] );

	} );

	it( 'accepts trailing commas without touching commas inside strings', async () => {

		const chunk = 'data/a,}b",].sog'; // the quote is escaped in the JSON text
		const text = `{
			"name": "quote \\" comma ,} bracket ,]",
			"totalSplats": 3,
			"lodSplats": [ 3, ],
			"totalLevels": 1,
			"root": {
				"id": "0",
				"splatFiles": [ ${ JSON.stringify( chunk ) }, ],
				"child": { "0": { "id": "0_0", "childNum": 0, "data": { "3dgs": { "name": 0, "start": 0, "count": 3, }, }, }, },
			},
		}`;

		assert.throws( () => JSON.parse( text ) );

		const dir = addFixture( { 'meta.lcc2': text, [ chunk ]: createSogChunk( 3, 1 ) } );
		const geometry = await new LCC2Loader().setWebPDecoder( createFakeWebPDecoder() ).loadAsync( baseUrl + dir + 'meta.lcc2' );

		assert.equal( geometry.getAttribute( 'position' ).count, 3 );
		assert.deepEqual( positionsOf( geometry ), new Array( 9 ).fill( 1 ) );
		assert.ok( requestsUnder( dir ).includes( chunk ) );

	} );

	it( 'normalizes the legacy protocol fields', async () => {

		const meta = {
			total_splats: 3,
			lod_3dgs_info: [ 1, 2 ], // low -> high, reversed to lodSplats
			lod_level: 2,
			root: {
				id: '0',
				files: [ '/data/3dgs/low', 'data/3dgs/high.sog' ],
				child_num: 1,
				child: [ {
					id: '0_0',
					child_num: 1,
					data: { '3dgs': { name: 0, count: 1 } },
					child: [ leaf( '0_0_0', 1, 2 ) ]
				} ]
			}
		};

		const dir = addFixture( {
			'meta.lcc2': JSON.stringify( meta ),
			'data/3dgs/low.sog': createSogChunk( 1, 5 ),
			'data/3dgs/high.sog': createSogChunk( 2, 3 )
		} );

		const loader = new LCC2Loader().setWebPDecoder( createFakeWebPDecoder() );
		const high = await loader.loadAsync( baseUrl + dir + 'meta.lcc2' );
		assert.deepEqual( positionsOf( high ), new Array( 6 ).fill( 3 ) );

		loader.maxPoints = 1;
		const low = await loader.loadAsync( baseUrl + dir + 'meta.lcc2' );
		assert.deepEqual( positionsOf( low ), new Array( 3 ).fill( 5 ) );

		assert.deepEqual( requestsUnder( dir ).sort(), [ 'data/3dgs/high.sog', 'data/3dgs/low.sog', 'meta.lcc2', 'meta.lcc2' ] );

	} );

	it( 'reports invalid JSON through onError', async () => {

		const dir = addFixture( { 'meta.lcc2': '{ not json' } );
		await assert.rejects( new LCC2Loader().loadAsync( baseUrl + dir + 'meta.lcc2' ), SyntaxError );

	} );

} );

describe( 'LOD selection', () => {

	const cases = [
		{ maxPoints: 10000000, file: 'data/3dgs/l0.sog', position: 0, count: 4 },
		{ maxPoints: 4, file: 'data/3dgs/l0.sog', position: 0, count: 4 },
		{ maxPoints: 3, file: 'data/3dgs/l1.sog', position: 1, count: 2 },
		{ maxPoints: 2, file: 'data/3dgs/l1.sog', position: 1, count: 2 },
		{ maxPoints: 1, file: 'data/3dgs/l2.sog', position: 2, count: 1 },
		{ maxPoints: 0, file: 'data/3dgs/l2.sog', position: 2, count: 1 } // falls back to the lowest detail
	];

	for ( const { maxPoints, file, position, count } of cases ) {

		it( `maxPoints = ${ maxPoints } loads ${ file }`, async () => {

			const dir = createLodFixture();
			const loader = new LCC2Loader().setWebPDecoder( createFakeWebPDecoder() );
			loader.maxPoints = maxPoints;
			const geometry = await loader.loadAsync( baseUrl + dir + 'meta.lcc2' );

			assert.equal( geometry.getAttribute( 'position' ).count, count );
			assert.deepEqual( positionsOf( geometry ), new Array( count * 3 ).fill( position ) );
			assert.deepEqual( requestsUnder( dir ), [ 'meta.lcc2', file ] );

		} );

	}

	it( 'downloads a file shared by several nodes only once', async () => {

		const dir = createLodFixture();
		await new LCC2Loader().setWebPDecoder( createFakeWebPDecoder() ).loadAsync( baseUrl + dir + 'meta.lcc2' );
		assert.equal( requestsUnder( dir ).filter( ( r ) => r === 'data/3dgs/l0.sog' ).length, 1 );

	} );

	it( 'fails when the selected level has no chunks', async () => {

		const meta = { lodSplats: [ 1 ], totalLevels: 1, root: { id: '0', splatFiles: [], child: {} } };
		const dir = addFixture( { 'meta.lcc2': JSON.stringify( meta ) } );
		await assert.rejects( new LCC2Loader().loadAsync( baseUrl + dir + 'meta.lcc2' ), /^Error: LCC2Loader: No chunks found$/ );

	} );

} );

describe( 'WebP decoder loading', () => {

	let tempDir;

	before( async () => {

		tempDir = await mkdtemp( join( tmpdir(), 'lcc2-test-' ) );

	} );

	after( () => rm( tempDir, { recursive: true, force: true } ) );

	it( 'does not load the WebP decoder for .spz chunks', async () => {

		const dir = createLodFixture( '.spz' );
		const loader = new LCC2Loader().setWebPDecoderPath( 'file:///does/not/exist/decode.js' );
		const geometry = await loader.loadAsync( baseUrl + dir + 'meta.lcc2' );

		assert.equal( geometry.getAttribute( 'position' ).count, 4 );
		assert.deepEqual( positionsOf( geometry ), new Array( 12 ).fill( 0 ) );
		assert.deepEqual( requestsUnder( dir ), [ 'meta.lcc2', 'data/3dgs/l0.spz' ] );

	} );

	it( 'reports a failed import with the path and cause, and retries on the next load', async () => {

		const path = join( tempDir, 'decode.js' );
		const url = pathToFileURL( path ).href;
		const dir = createLodFixture();
		const loader = new LCC2Loader().setWebPDecoderPath( url );

		await assert.rejects( loader.loadAsync( baseUrl + dir + 'meta.lcc2' ), ( e ) => {

			assert.equal( e.message, `LCC2Loader: Failed to load WebP decoder from "${ url }".` );
			assert.ok( e.cause instanceof Error );
			return true;

		} );

		// A module with the @jsquash/webp decode() signature, backed by the fake decoder format.
		await writeFile( path, `
			export default async function decode( buffer ) {

				const { width, height, fill } = JSON.parse( new TextDecoder().decode( buffer ) );
				const data = new Uint8ClampedArray( width * height * 4 );
				for ( let i = 0; i < data.length; i += 4 ) data.set( fill, i );
				return { data, width, height };

			}
		` );

		// Same path again: the failed promise must not have been cached.
		const geometry = await loader.loadAsync( baseUrl + dir + 'meta.lcc2' );
		assert.equal( geometry.getAttribute( 'position' ).count, 4 );

	} );

	it( 'loads the decoder module once per path', async () => {

		const path = join( tempDir, 'counting.js' );
		await writeFile( path, `
			globalThis.__lcc2ImportCount = ( globalThis.__lcc2ImportCount || 0 ) + 1;

			export default async function decode( buffer ) {

				const { width, height, fill } = JSON.parse( new TextDecoder().decode( buffer ) );
				const data = new Uint8ClampedArray( width * height * 4 );
				for ( let i = 0; i < data.length; i += 4 ) data.set( fill, i );
				return { data, width, height };

			}
		` );

		const url = pathToFileURL( path ).href;
		const dir = createLodFixture();

		await new LCC2Loader().setWebPDecoderPath( url ).loadAsync( baseUrl + dir + 'meta.lcc2' );
		await new LCC2Loader().setWebPDecoderPath( url ).loadAsync( baseUrl + dir + 'meta.lcc2' );
		assert.equal( globalThis.__lcc2ImportCount, 1 );

	} );

	it( 'rejects textures smaller than the splat count', async () => {

		const meta = {
			lodSplats: [ 4 ],
			totalLevels: 1,
			root: { id: '0', splatFiles: [ 'small.sog' ], child: { 0: leaf( '0_0', 0, 4 ) } }
		};

		const dir = addFixture( { 'meta.lcc2': JSON.stringify( meta ), 'small.sog': createSogChunk( 4, 0, { textureWidth: 3 } ) } );
		const loader = new LCC2Loader().setWebPDecoder( createFakeWebPDecoder() );
		await assert.rejects( loader.loadAsync( baseUrl + dir + 'meta.lcc2' ), /^Error: LCC2Loader: SOG texture "means_l\.webp" is too small\.$/ );

	} );

} );
