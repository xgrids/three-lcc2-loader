// SPZ chunk decoding. three.js' SPZLoader is the reference: every synthetic SPZ
// file is decoded by both loaders and all attributes must match byte for byte.

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { gzipSync } from 'three/addons/libs/fflate.module.js';
import { SPZLoader } from 'three/addons/loaders/SPZLoader.js';
import { SH_BAND_WORDS } from 'three/addons/utils/GaussianSplatUtils.js';
import { LCC2Loader } from '../../src/LCC2Loader.js';
import { installProgressEvent, singleLevelMeta, startFixtureServer } from './helpers.js';

installProgressEvent();

const ATTRIBUTES = [ 'position', 'covariance', 'color', 'sphericalHarmonics1', 'sphericalHarmonics2', 'sphericalHarmonics3' ];
const SH_COMPONENTS = [ 0, 9, 24, 45 ]; // bytes per splat for SH degree 0..3

let server;

before( async () => {

	server = await startFixtureServer();

} );

after( () => server.close() );

// --- SPZ builders ---

// Deterministic pseudo-random bytes (mulberry32).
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

function randomBytes( random, length ) {

	const bytes = new Uint8Array( length );
	for ( let i = 0; i < length; i ++ ) bytes[ i ] = Math.floor( random() * 256 );
	return bytes;

}

// The per-attribute streams of an SPZ file, in file order.
function createSpzStreams( { version, count, shDegree, seed } ) {

	const random = createRandom( seed );
	const rotations = randomBytes( random, count * ( version >= 3 ? 4 : 3 ) );

	if ( version >= 3 ) {

		// Make sure every "largest component" index (top two bits) occurs.
		for ( let i = 0; i < count; i ++ ) rotations[ i * 4 + 3 ] = ( rotations[ i * 4 + 3 ] & 0x3f ) | ( ( i % 4 ) << 6 );

	}

	return [
		randomBytes( random, count * 9 ), // positions, 3 x 24-bit fixed point
		randomBytes( random, count ), // alphas
		randomBytes( random, count * 3 ), // colors
		randomBytes( random, count * 3 ), // scales
		rotations,
		randomBytes( random, count * SH_COMPONENTS[ shDegree ] ) // spherical harmonics
	];

}

function spzHeader( size, { version, count, shDegree, fractionalBits = 12 } ) {

	const bytes = new Uint8Array( size );
	const view = new DataView( bytes.buffer );
	view.setUint32( 0, 0x5053474e, true ); // 'NGSP'
	view.setUint32( 4, version, true );
	view.setUint32( 8, count, true );
	view.setUint8( 12, shDegree );
	view.setUint8( 13, fractionalBits );
	return { bytes, view };

}

// SPZ v2/v3: gzip of a 16-byte header followed by all streams.
function createSpzV2V3( options ) {

	const streams = createSpzStreams( options );
	const bodySize = streams.reduce( ( sum, s ) => sum + s.length, 0 );
	const { bytes } = spzHeader( 16 + bodySize, options );

	let offset = 16;
	for ( const stream of streams ) {

		bytes.set( stream, offset );
		offset += stream.length;

	}

	return gzipSync( bytes );

}

// A ZSTD frame made of raw (uncompressed) blocks.
function zstdRawFrame( data ) {

	const MAX_BLOCK = 128 * 1024;
	const blocks = Math.max( 1, Math.ceil( data.length / MAX_BLOCK ) );
	const out = new Uint8Array( 4 + 1 + 4 + blocks * 3 + data.length );
	const view = new DataView( out.buffer );

	view.setUint32( 0, 0xFD2FB528, true ); // magic
	out[ 4 ] = 0xA0; // frame header: 4-byte content size, single segment
	view.setUint32( 5, data.length, true );

	let offset = 9;

	for ( let i = 0; i < blocks; i ++ ) {

		const chunk = data.subarray( i * MAX_BLOCK, ( i + 1 ) * MAX_BLOCK );
		const last = i === blocks - 1 ? 1 : 0;
		const header = last | ( 0 << 1 ) | ( chunk.length << 3 ); // block type 0 = raw
		out[ offset ] = header & 0xff;
		out[ offset + 1 ] = ( header >> 8 ) & 0xff;
		out[ offset + 2 ] = ( header >> 16 ) & 0xff;
		out.set( chunk, offset + 3 );
		offset += 3 + chunk.length;

	}

	return out;

}

// SPZ v4: 32-byte header, table of contents, then one ZSTD frame per stream.
function createSpzV4( options ) {

	const streams = createSpzStreams( { ...options, version: 4 } ).filter( ( s ) => s.length > 0 );
	const frames = streams.map( zstdRawFrame );
	const tocOffset = 32;
	const size = tocOffset + frames.length * 16 + frames.reduce( ( sum, f ) => sum + f.length, 0 );
	const { bytes, view } = spzHeader( size, { ...options, version: 4 } );

	view.setUint8( 15, frames.length );
	view.setUint32( 16, tocOffset, true );

	let offset = tocOffset + frames.length * 16;

	frames.forEach( ( frame, i ) => {

		view.setBigUint64( tocOffset + i * 16, BigInt( frame.length ), true );
		view.setBigUint64( tocOffset + i * 16 + 8, BigInt( streams[ i ].length ), true );
		bytes.set( frame, offset );
		offset += frame.length;

	} );

	return bytes;

}

function createSpz( options ) {

	return options.version === 4 ? createSpzV4( options ) : createSpzV2V3( options );

}

// --- Comparison helpers ---

async function referenceGeometry( spzBytes ) {

	return new SPZLoader().parse( spzBytes.slice().buffer );

}

async function loadLcc2( files, nodes ) {

	const splatFiles = files.map( ( _, i ) => `data/3dgs/${ i }.spz` );
	const entries = { 'meta.lcc2': singleLevelMeta( splatFiles, nodes, '.spz' ) };
	files.forEach( ( bytes, i ) => entries[ splatFiles[ i ] ] = bytes );

	const dir = server.addFixture( entries );
	return new LCC2Loader().loadAsync( server.baseUrl + dir + 'meta.lcc2' );

}

// Bytes of splats [start, start + count) of one attribute.
function attributeBytes( geometry, name, start, count ) {

	const attribute = geometry.getAttribute( name );
	if ( attribute === undefined ) return null;

	const array = attribute.array;
	const itemBytes = attribute.itemSize * array.BYTES_PER_ELEMENT;
	return new Uint8Array( array.buffer, array.byteOffset + start * itemBytes, count * itemBytes );

}

function assertSplatsEqual( actual, actualStart, expected, expectedStart, count, names = ATTRIBUTES ) {

	for ( const name of names ) {

		const a = attributeBytes( actual, name, actualStart, count );
		const e = attributeBytes( expected, name, expectedStart, count );
		assert.ok( a !== null && e !== null, `${ name } is missing` );
		assert.ok( Buffer.from( a ).equals( Buffer.from( e ) ), `${ name } differs` );

	}

}

function assertSameAttributes( actual, expected ) {

	for ( const name of ATTRIBUTES ) {

		assert.equal( actual.getAttribute( name ) !== undefined, expected.getAttribute( name ) !== undefined, `${ name } presence` );

	}

}

// --- Tests ---

describe( 'SPZ chunks match three.js SPZLoader', () => {

	for ( const version of [ 2, 3, 4 ] ) {

		for ( const shDegree of [ 0, 1, 2, 3 ] ) {

			it( `SPZ v${ version }, SH degree ${ shDegree }`, async () => {

				const count = 37;
				const spz = createSpz( { version, count, shDegree, seed: version * 10 + shDegree } );
				const expected = await referenceGeometry( spz );
				const actual = await loadLcc2( [ spz ], [ { name: 0, start: 0, count } ] );

				assert.equal( actual.getAttribute( 'position' ).count, count );
				assertSameAttributes( actual, expected );
				assertSplatsEqual( actual, 0, expected, 0, count, ATTRIBUTES.filter( ( name ) => expected.getAttribute( name ) !== undefined ) );

			} );

		}

	}

	it( 'SPZ v4 larger than one ZSTD block', async () => {

		const count = 20000; // the position stream alone is 180 KB
		const spz = createSpz( { version: 4, count, shDegree: 1, seed: 99 } );
		const expected = await referenceGeometry( spz );
		const actual = await loadLcc2( [ spz ], [ { name: 0, start: 0, count } ] );

		assertSplatsEqual( actual, 0, expected, 0, count, [ 'position', 'covariance', 'color', 'sphericalHarmonics1' ] );

	} );

} );

describe( 'SPZ node ranges', () => {

	it( 'copies [start, start + count) of each node in node order', async () => {

		const spz = createSpz( { version: 3, count: 20, shDegree: 2, seed: 7 } );
		const expected = await referenceGeometry( spz );
		const actual = await loadLcc2( [ spz ], [ { name: 0, start: 12, count: 5 }, { name: 0, start: 2, count: 4 } ] );

		assert.equal( actual.getAttribute( 'position' ).count, 9 );
		assertSplatsEqual( actual, 0, expected, 12, 5, ATTRIBUTES.slice( 0, 5 ) );
		assertSplatsEqual( actual, 5, expected, 2, 4, ATTRIBUTES.slice( 0, 5 ) );

	} );

	it( 'merges files with different SH degrees and leaves missing bands neutral', async () => {

		const low = createSpz( { version: 3, count: 6, shDegree: 1, seed: 1 } );
		const high = createSpz( { version: 3, count: 8, shDegree: 3, seed: 2 } );
		const none = createSpz( { version: 3, count: 4, shDegree: 0, seed: 3 } );
		const expectedLow = await referenceGeometry( low );
		const expectedHigh = await referenceGeometry( high );
		const expectedNone = await referenceGeometry( none );

		const actual = await loadLcc2( [ low, high, none ], [
			{ name: 0, start: 0, count: 6 },
			{ name: 1, start: 0, count: 8 },
			{ name: 2, start: 0, count: 4 }
		] );

		assert.equal( actual.getAttribute( 'position' ).count, 18 );
		assertSplatsEqual( actual, 0, expectedLow, 0, 6, [ 'position', 'covariance', 'color', 'sphericalHarmonics1' ] );
		assertSplatsEqual( actual, 6, expectedHigh, 0, 8 );
		assertSplatsEqual( actual, 14, expectedNone, 0, 4, [ 'position', 'covariance', 'color' ] );

		// Bands a file does not have keep the neutral value 128 (coefficient 0).
		const neutral = ( name, start, count ) => attributeBytes( actual, name, start, count ).every( ( b ) => b === 128 );
		assert.ok( neutral( 'sphericalHarmonics2', 0, 6 ) && neutral( 'sphericalHarmonics3', 0, 6 ), 'degree-1 file, bands 2-3' );
		assert.ok( neutral( 'sphericalHarmonics1', 14, 4 ) && neutral( 'sphericalHarmonics2', 14, 4 ) && neutral( 'sphericalHarmonics3', 14, 4 ), 'degree-0 file' );
		assert.equal( actual.getAttribute( 'sphericalHarmonics3' ).itemSize, SH_BAND_WORDS[ 3 ] );

	} );

} );
