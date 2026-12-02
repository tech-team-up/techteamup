// Every test runs on one fixed clock and reply language (Admin settings > Time and language): a zone
// with summer time, so the cases around the clocks changing are real ones.
import { setClock } from '../src/clock.js';

setClock({ zone: 'Europe/London', label: 'UK', language: 'UK English' });
