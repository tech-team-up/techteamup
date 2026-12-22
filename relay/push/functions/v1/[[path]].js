// POST /v1/register, /v1/send, /v1/unregister (relay/push/lib/relay.js).
import { handle } from '../../lib/relay.js';

export const onRequest = ({ request, env }) => handle(request, env, { cache: caches.default });
