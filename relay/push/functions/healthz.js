// GET /healthz: the relay is up and which platforms it can send to (relay/push/lib/relay.js).
import { handle } from '../lib/relay.js';

export const onRequest = ({ request, env }) => handle(request, env, { cache: null });
