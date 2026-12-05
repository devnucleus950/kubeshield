// The private header the custom server (server.ts) fills with the TCP peer address.
// It always overwrites what the client sent, so it can be trusted inside the app.
export const PEER_HEADER = 'x-ks-peer';
