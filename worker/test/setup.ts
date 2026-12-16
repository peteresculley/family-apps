import { afterEach, beforeEach } from 'vitest';
import { finish, start } from './harness.js';

beforeEach(start);
afterEach(finish);
