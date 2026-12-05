// Share links keep the code in the URL fragment, deflated and base64url-encoded.
async function pipe(bytes, transform) {
	return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(transform)).arrayBuffer());
}

export async function encodeShare(text) {
	const packed = await pipe(new TextEncoder().encode(text), new CompressionStream('deflate-raw'));
	let bin = '';
	for (const b of packed) bin += String.fromCharCode(b);
	return 'code=' + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function decodeShare(hash) {
	const value = new URLSearchParams(hash).get('code');
	if (!value) throw new Error('no code');
	const bin = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
	const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
	return new TextDecoder().decode(await pipe(bytes, new DecompressionStream('deflate-raw')));
}
