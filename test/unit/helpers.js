// Shared helpers for the unit tests. Not a test file itself (no .test.js suffix).

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, sep } from 'node:path';

import { strToU8 } from 'three/addons/libs/fflate.module.js';

// FileLoader reports progress with ProgressEvent, which Node does not provide.
function installProgressEvent() {

	if ( globalThis.ProgressEvent !== undefined ) return;

	globalThis.ProgressEvent = class ProgressEvent extends Event {

		constructor( type, init = {} ) {

			super( type );
			this.lengthComputable = init.lengthComputable ?? false;
			this.loaded = init.loaded ?? 0;
			this.total = init.total ?? 0;

		}

	};

}

// HTTP server for test fixtures. Files registered with addFixture() are served
// from memory. With `root`, other paths are served from that directory.
async function startFixtureServer( { root = null } = {} ) {

	const files = new Map(); // pathname -> Uint8Array
	const requests = [];
	const rootDir = root === null ? null : normalize( root.endsWith( sep ) ? root : root + sep );

	const server = createServer( async ( req, res ) => {

		const pathname = decodeURIComponent( new URL( req.url, 'http://localhost' ).pathname );
		requests.push( pathname );
		let data = files.get( pathname );

		if ( data === undefined && rootDir !== null ) {

			const path = normalize( join( rootDir, pathname ) );

			if ( path.startsWith( rootDir ) ) {

				try {

					data = await readFile( path );

				} catch {

					data = undefined;

				}

			}

		}

		if ( data === undefined ) res.writeHead( 404 ).end();
		else res.writeHead( 200 ).end( data );

	} );

	await new Promise( ( resolve ) => server.listen( 0, '127.0.0.1', resolve ) );

	let fixtureId = 0;

	return {

		baseUrl: `http://127.0.0.1:${ server.address().port }`,

		// Registers the given files under a fresh directory and returns its URL path.
		addFixture( entries ) {

			const dir = `/fixture${ fixtureId ++ }/`;

			for ( const [ name, data ] of Object.entries( entries ) ) {

				files.set( dir + name, typeof data === 'string' ? strToU8( data ) : data );

			}

			return dir;

		},

		requestsUnder( dir ) {

			return requests.filter( ( r ) => r.startsWith( dir ) ).map( ( r ) => r.slice( dir.length ) );

		},

		close() {

			return new Promise( ( resolve ) => server.close( resolve ) );

		}

	};

}

// A fake WebP decoder. The "WebP" bytes are JSON describing the image: either
// a solid `fill` color or the full RGBA `data`.
function createFakeWebPDecoder() {

	return {
		calls: 0,
		async decode( bytes ) {

			this.calls ++;
			const { width, height, fill, data } = JSON.parse( new TextDecoder().decode( bytes ) );
			const rgba = new Uint8Array( width * height * 4 );

			if ( data !== undefined ) {

				rgba.set( data );

			} else {

				for ( let i = 0; i < rgba.length; i += 4 ) rgba.set( fill, i );

			}

			return { rgba, width, height };

		}
	};

}

function fakeWebP( width, height, fill ) {

	return strToU8( JSON.stringify( { width, height, fill } ) );

}

function fakeWebPPixels( width, height, data ) {

	return strToU8( JSON.stringify( { width, height, data: Array.from( data ) } ) );

}

// meta.lcc2 with a single LOD level whose nodes are the given `{ name, start, count }` entries.
function singleLevelMeta( splatFiles, nodes, splatType = '.sog' ) {

	const child = {};
	nodes.forEach( ( node, i ) => {

		child[ i ] = { id: '0_' + i, childNum: 0, data: { '3dgs': node } };

	} );

	const total = nodes.reduce( ( sum, node ) => sum + node.count, 0 );

	return JSON.stringify( {
		totalSplats: total,
		lodSplats: [ total ],
		totalLevels: 1,
		splatType,
		root: { id: '0', splatFiles, childNum: nodes.length, child }
	} );

}

export {
	createFakeWebPDecoder,
	fakeWebP,
	fakeWebPPixels,
	installProgressEvent,
	singleLevelMeta,
	startFixtureServer
};
