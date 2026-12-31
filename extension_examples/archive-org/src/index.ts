import { defineExtension } from '#sdk';
import { createArchive } from './archive.ts';

export { createArchive };
export default defineExtension(createArchive());
