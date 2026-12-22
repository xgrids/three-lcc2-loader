// SOG v2 chunk decoding. Expected values are computed from the SOG v2
// specification (https://developer.playcanvas.com/user-manual/gaussian-splatting/formats/sog-v2/),
// independently of the loader code. Textures are served by a fake WebP decoder.

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { strToU8, zipSync } from 'three/addons/libs/fflate.module.js';
import { SH_BAND_WORDS, writeCovariance } from 'three/addons/utils/GaussianSplatUtils.js';
import { LCC2Loader } from '../../src/LCC2Loader.js';
import { createFakeWebPDecoder, fakeWebPPixels, installProgressEvent, singleLevelMeta, startFixtureServer } from './helpers.js';

installProgressEvent();

const SH_C0 = 0.28209479177387814;
const SH_COEFFS = [ 0, 3, 8, 15 ]; // coefficients per color channel for 1..3 bands

let server;

before( async () => {

	server = await startFixtureServer();

} );

after( () => server.close() );

// --- SOG builder ---

function createRandom( seed ) {

	let s = seed >>> 0;

	return () => {

		s = ( s + 0x6D2B79F5 ) >>> 0;
		let t = s;
		t = Math.imul( t ^ ( t >>> 15 ), t | 1 );
		t ^= t + Math.imul( t ^ ( t >>> 7 ), t | 61 );
		return ( ( t ^ ( t >>> 14 ) ) >>> 0 ) / 4294967296;

	};

}

function randomByte( random ) {

	return Math.floor( random() * 256 );

}

function randomCodebook( random, min, max ) {

	return Array.from( { length: 256 }, () => min + ( max - min ) * random() );

}

// Builds a SOG v2 chunk with random per-splat data. Returns the zip bytes and
// the raw texture data needed to compute expected values.
function createSog( { count, width = count, bands = 0, paletteCount = 0, seed = 1, quatTags = null, version = 2, labelOverrides = {} } ) {

	const random = createRandom( seed );
	const height = Math.ceil( count / width );
	const pixels = width * height;

	const texture = ( fill ) => {

		const data = new Uint8Array( pixels * 4 );
		for ( let i = 0; i < pixels; i ++ ) fill( data, i * 4, i );
		return data;

	};

	const meansL = texture( ( d, o ) => d.set( [ randomByte( random ), randomByte( random ), randomByte( random ), 255 ], o ) );
	const meansU = texture( ( d, o ) => d.set( [ randomByte( random ), randomByte( random ), randomByte( random ), 255 ], o ) );
	const scales = texture( ( d, o ) => d.set( [ randomByte( random ), randomByte( random ), randomByte( random ), 255 ], o ) );
	const quats = texture( ( d, o, i ) => d.set( [ randomByte( random ), randomByte( random ), randomByte( random ), quatTags ? quatTags[ i % quatTags.length ] : 252 + ( i % 4 ) ], o ) );
	const sh0 = texture( ( d, o ) => d.set( [ randomByte( random ), randomByte( random ), randomByte( random ), randomByte( random ) ], o ) );

	const meta = {
		version,
		count,
		means: { mins: [ - 2, - 1.5, - 0.5 ], maxs: [ 1, 2.5, 3 ], files: [ 'means_l.webp', 'means_u.webp' ] },
		scales: { codebook: randomCodebook( random, - 8, 1 ), files: [ 'scales.webp' ] },
		quats: { files: [ 'quats.webp' ] },
		sh0: { codebook: randomCodebook( random, - 3, 3 ), files: [ 'sh0.webp' ] }
	};

	const zipFiles = {
		'means_l.webp': fakeWebPPixels( width, height, meansL ),
		'means_u.webp': fakeWebPPixels( width, height, meansU ),
		'scales.webp': fakeWebPPixels( width, height, scales ),
		'quats.webp': fakeWebPPixels( width, height, quats ),
		'sh0.webp': fakeWebPPixels( width, height, sh0 )
	};

	let labels = null;
	let centroids = null;
	let centroidsWidth = 0;

	if ( bands > 0 ) {

		const coeffs = SH_COEFFS[ bands ];
		centroidsWidth = 64 * coeffs;
		const centroidsHeight = Math.ceil( paletteCount / 64 );

		centroids = new Uint8Array( centroidsWidth * centroidsHeight * 4 );
		for ( let i = 0; i < centroids.length; i += 4 ) centroids.set( [ randomByte( random ), randomByte( random ), randomByte( random ), 255 ], i );

		// 16-bit labels; the first ones hit row 0, row > 0 and labels >= 256 (which need the G byte).
		labels = texture( ( d, o, i ) => {

			let label = i < 3 ? [ 0, 70 % paletteCount, paletteCount - 1 ][ i ] : Math.floor( random() * paletteCount );
			if ( labelOverrides[ i ] !== undefined ) label = labelOverrides[ i ];
			d.set( [ label & 0xff, label >> 8, 0, 255 ], o );

		} );

		meta.shN = { count: paletteCount, bands, codebook: randomCodebook( random, - 1.2, 1.2 ), files: [ 'shN_centroids.webp', 'shN_labels.webp' ] };
		zipFiles[ 'shN_centroids.webp' ] = fakeWebPPixels( centroidsWidth, centroidsHeight, centroids );
		zipFiles[ 'shN_labels.webp' ] = fakeWebPPixels( width, height, labels );

	}

	zipFiles[ 'meta.json' ] = strToU8( JSON.stringify( meta ) );

	return {
		bytes: zipSync( zipFiles ),
		meta,
		data: { meansL, meansU, scales, quats, sh0, labels, centroids, centroidsWidth }
	};

}

// --- Expected values from the SOG v2 spec ---

const lerp = ( a, b, t ) => a + ( b - a ) * t;
const unlog = ( n ) => Math.sign( n ) * ( Math.exp( Math.abs( n ) ) - 1 );
const toComp = ( c ) => ( c / 255 - 0.5 ) * 2.0 / Math.SQRT2;

function expectedSplat( sog, i ) {

	const { meta, data } = sog;
	const o = i * 4;

	const position = [ 0, 1, 2 ].map( ( axis ) => {

		const q = ( data.meansU[ o + axis ] << 8 ) | data.meansL[ o + axis ];
		return unlog( lerp( meta.means.mins[ axis ], meta.means.maxs[ axis ], q / 65535 ) );

	} );

	const [ sx, sy, sz ] = [ 0, 1, 2 ].map( ( axis ) => Math.exp( meta.scales.codebook[ data.scales[ o + axis ] ] ) );

	// q = [ w, x, y, z ]
	let q;
	const mode = data.quats[ o + 3 ] - 252;

	if ( mode >= 0 && mode <= 3 ) {

		const a = toComp( data.quats[ o ] );
		const b = toComp( data.quats[ o + 1 ] );
		const c = toComp( data.quats[ o + 2 ] );
		const d = Math.sqrt( Math.max( 0, 1 - ( a * a + b * b + c * c ) ) );
		// Spec §3.2: mode 0..3 = the omitted component is w, x, y or z.
		const byMode = [[ d, a, b, c ], [ a, d, b, c ], [ a, b, d, c ], [ a, b, c, d ]];
		q = byMode[ mode ];

	} else {

		q = [ 1, 0, 0, 0 ]; // reserved tag: the loader falls back to the identity rotation

	}

	const covariance = new Float32Array( 6 );
	writeCovariance( covariance, 0, sx, sy, sz, q[ 1 ], q[ 2 ], q[ 3 ], q[ 0 ] );

	const color = [ 0, 1, 2 ].map( ( c ) => {

		const v = 0.5 + meta.sh0.codebook[ data.sh0[ o + c ] ] * SH_C0;
		return Math.round( Math.min( 1, Math.max( 0, v ) ) * 255 );

	} );
	color.push( data.sh0[ o + 3 ] );

	return { position, covariance, color };

}

// Expected packed SH bytes per band for splat i: { 1: [...], 2: [...], 3: [...] }.
function expectedSH( sog, i ) {

	const { meta, data } = sog;
	const result = {};

	for ( let band = 1; band <= 3; band ++ ) result[ band ] = new Array( SH_BAND_WORDS[ band ] * 4 ).fill( 128 );
	if ( meta.shN === undefined ) return result;

	const coeffs = SH_COEFFS[ meta.shN.bands ];
	const label = data.labels[ i * 4 ] + ( data.labels[ i * 4 + 1 ] << 8 );

	for ( let c = 0; c < coeffs; c ++ ) {

		const u = ( label % 64 ) * coeffs + c;
		const v = Math.floor( label / 64 );
		const p = ( v * data.centroidsWidth + u ) * 4;
		const band = c < 3 ? 1 : ( c < 8 ? 2 : 3 );
		const local = c - [ 0, 0, 3, 8 ][ band ];

		for ( let channel = 0; channel < 3; channel ++ ) {

			const value = meta.shN.codebook[ data.centroids[ p + channel ] ];
			result[ band ][ local * 3 + channel ] = Math.round( Math.min( 255, Math.max( 0, value * 128 + 128 ) ) );

		}

	}

	return result;

}

// --- Comparison helpers ---

async function loadLcc2( sogs, nodes ) {

	const splatFiles = sogs.map( ( _, i ) => `data/3dgs/${ i }.sog` );
	const entries = { 'meta.lcc2': singleLevelMeta( splatFiles, nodes ) };
	sogs.forEach( ( sog, i ) => entries[ splatFiles[ i ] ] = sog.bytes );

	const dir = server.addFixture( entries );
	return new LCC2Loader().setWebPDecoder( createFakeWebPDecoder() ).loadAsync( server.baseUrl + dir + 'meta.lcc2' );

}

function assertClose( actual, expected, message ) {

	const tolerance = 1e-5 * Math.max( 1, Math.abs( expected ) );
	assert.ok( Math.abs( actual - expected ) <= tolerance, `${ message }: ${ actual } != ${ expected }` );

}

// Checks splats [ outStart, outStart + count ) of the geometry against splats
// [ sogStart, sogStart + count ) of the SOG chunk.
function assertSplats( geometry, outStart, sog, sogStart, count ) {

	const position = geometry.getAttribute( 'position' ).array;
	const covariance = geometry.getAttribute( 'covariance' ).array;
	const color = geometry.getAttribute( 'color' ).array;

	for ( let k = 0; k < count; k ++ ) {

		const g = outStart + k;
		const expected = expectedSplat( sog, sogStart + k );

		for ( let j = 0; j < 3; j ++ ) assertClose( position[ g * 3 + j ], expected.position[ j ], `splat ${ g } position[${ j }]` );
		for ( let j = 0; j < 6; j ++ ) assertClose( covariance[ g * 6 + j ], expected.covariance[ j ], `splat ${ g } covariance[${ j }]` );
		assert.deepEqual( Array.from( color.subarray( g * 4, g * 4 + 4 ) ), expected.color, `splat ${ g } color` );

	}

}

function assertSH( geometry, outStart, sog, sogStart, count ) {

	for ( let k = 0; k < count; k ++ ) {

		const g = outStart + k;
		const expected = expectedSH( sog, sogStart + k );

		for ( let band = 1; band <= 3; band ++ ) {

			const attribute = geometry.getAttribute( `sphericalHarmonics${ band }` );
			if ( attribute === undefined ) continue;

			const stride = SH_BAND_WORDS[ band ] * 4;
			const bytes = new Uint8Array( attribute.array.buffer, attribute.array.byteOffset + g * stride, stride );
			assert.deepEqual( Array.from( bytes ), expected[ band ], `splat ${ g } band ${ band }` );

		}

	}

}

// --- Tests ---

describe( 'SOG v2 attributes', () => {

	it( 'decodes position, covariance and color for all four quaternion modes', async () => {

		const sog = createSog( { count: 40, width: 7, seed: 11 } ); // 7 x 6 texture, two trailing pixels
		const geometry = await loadLcc2( [ sog ], [ { name: 0, start: 0, count: 40 } ] );

		assert.equal( geometry.getAttribute( 'position' ).count, 40 );
		assert.equal( geometry.getAttribute( 'sphericalHarmonics1' ), undefined );
		assertSplats( geometry, 0, sog, 0, 40 );

	} );

	it( 'falls back to the identity rotation for reserved quaternion tags', async () => {

		const sog = createSog( { count: 4, seed: 12, quatTags: [ 0, 128, 251, 255 ] } );
		const geometry = await loadLcc2( [ sog ], [ { name: 0, start: 0, count: 4 } ] );

		assertSplats( geometry, 0, sog, 0, 4 );

		// Identity rotation: the covariance is diagonal.
		const covariance = geometry.getAttribute( 'covariance' ).array;
		for ( let i = 0; i < 3; i ++ ) assert.deepEqual( [ covariance[ i * 6 + 1 ], covariance[ i * 6 + 2 ], covariance[ i * 6 + 4 ] ], [ 0, 0, 0 ] );

	} );

	it( 'copies [start, start + count) of each node in node order', async () => {

		const a = createSog( { count: 10, seed: 21 } );
		const b = createSog( { count: 6, seed: 22 } );
		const geometry = await loadLcc2( [ a, b ], [
			{ name: 0, start: 6, count: 4 },
			{ name: 1, start: 0, count: 6 },
			{ name: 0, start: 1, count: 3 }
		] );

		assert.equal( geometry.getAttribute( 'position' ).count, 13 );
		assertSplats( geometry, 0, a, 6, 4 );
		assertSplats( geometry, 4, b, 0, 6 );
		assertSplats( geometry, 10, a, 1, 3 );

	} );

} );

describe( 'SOG v2 spherical harmonics', () => {

	for ( const bands of [ 1, 2, 3 ] ) {

		it( `decodes ${ bands } band${ bands > 1 ? 's' : '' }`, async () => {

			const sog = createSog( { count: 30, width: 8, bands, paletteCount: 300, seed: 30 + bands } );
			const geometry = await loadLcc2( [ sog ], [ { name: 0, start: 0, count: 30 } ] );

			for ( let band = 1; band <= 3; band ++ ) {

				const attribute = geometry.getAttribute( `sphericalHarmonics${ band }` );
				assert.equal( attribute !== undefined, band <= bands, `sphericalHarmonics${ band } presence` );
				if ( attribute !== undefined ) assert.equal( attribute.itemSize, SH_BAND_WORDS[ band ] );

			}

			assertSplats( geometry, 0, sog, 0, 30 );
			assertSH( geometry, 0, sog, 0, 30 );

		} );

	}

	it( 'merges chunks with different band counts and leaves missing bands neutral', async () => {

		const one = createSog( { count: 5, bands: 1, paletteCount: 70, seed: 41 } );
		const three = createSog( { count: 6, bands: 3, paletteCount: 100, seed: 42 } );
		const none = createSog( { count: 4, seed: 43 } );

		const geometry = await loadLcc2( [ one, three, none ], [
			{ name: 0, start: 0, count: 5 },
			{ name: 1, start: 0, count: 6 },
			{ name: 2, start: 0, count: 4 }
		] );

		assert.equal( geometry.getAttribute( 'sphericalHarmonics3' ).count, 15 );
		assertSH( geometry, 0, one, 0, 5 );
		assertSH( geometry, 5, three, 0, 6 );
		assertSH( geometry, 11, none, 0, 4 );

	} );

	it( 'leaves splats with an out-of-range label neutral', async () => {

		const sog = createSog( { count: 4, bands: 2, paletteCount: 70, seed: 51, labelOverrides: { 1: 200 } } ); // 200 >= paletteCount

		const geometry = await loadLcc2( [ sog ], [ { name: 0, start: 0, count: 4 } ] );
		const bytes = new Uint8Array( geometry.getAttribute( 'sphericalHarmonics2' ).array.buffer, SH_BAND_WORDS[ 2 ] * 4, SH_BAND_WORDS[ 2 ] * 4 );
		assert.ok( bytes.every( ( b ) => b === 128 ) );

		// The other splats are unaffected.
		assertSH( geometry, 0, sog, 0, 1 );
		assertSH( geometry, 2, sog, 2, 2 );

	} );

} );

describe( 'SOG errors', () => {

	it( 'rejects SOG versions other than 2', async () => {

		const sog = createSog( { count: 2, version: 3 } );
		await assert.rejects( loadLcc2( [ sog ], [ { name: 0, start: 0, count: 2 } ] ), /^Error: LCC2Loader: Unsupported SOG version 3\. LCC2 requires SOG V2\.$/ );

	} );

	it( 'reports a decoder module without a default export', async () => {

		const dir = await mkdtemp( join( tmpdir(), 'lcc2-sog-' ) );

		try {

			const path = join( dir, 'no-default.js' );
			await writeFile( path, 'export const decode = () => null;\n' );
			const url = pathToFileURL( path ).href;

			const sog = createSog( { count: 2 } );
			const fixture = server.addFixture( { 'meta.lcc2': singleLevelMeta( [ 'a.sog' ], [ { name: 0, start: 0, count: 2 } ] ), 'a.sog': sog.bytes } );

			await assert.rejects( new LCC2Loader().setWebPDecoderPath( url ).loadAsync( server.baseUrl + fixture + 'meta.lcc2' ), ( e ) => {

				assert.equal( e.message, `LCC2Loader: Failed to load WebP decoder from "${ url }".` );
				assert.equal( e.cause.message, 'LCC2Loader: WebP decoder module has no default export function.' );
				return true;

			} );

		} finally {

			await rm( dir, { recursive: true, force: true } );

		}

	} );

} );
