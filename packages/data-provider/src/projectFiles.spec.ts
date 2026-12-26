import {
  isProjectImage,
  getProjectFileMode,
  pickProjectFileMode,
  canProjectFileUseRead,
  getProjectFileAccept,
  getProjectDefaultFileMode,
  resolveProjectFileDelivery,
} from './projectFiles';
import { convertStringsToRegex } from './file-config';

describe('project file modes', () => {
  it('reads the stored mode, and takes a file without one as "search"', () => {
    const project = { context_file_ids: ['a'], read_file_ids: ['b'] };
    expect(['a', 'b', 'c'].map((id) => getProjectFileMode(project, id))).toEqual([
      'context',
      'read',
      'search',
    ]);
    expect(getProjectFileMode({}, 'a')).toBe('search');
  });

  it('takes "read" as the default until one is chosen', () => {
    expect(getProjectDefaultFileMode({})).toBe('read');
    expect(getProjectDefaultFileMode({ default_file_mode: 'context' })).toBe('context');
  });

  it('picks the preferred mode, or the first one the file can use', () => {
    expect(pickProjectFileMode(['context', 'read', 'search'], 'read')).toBe('read');
    expect(pickProjectFileMode(['context', 'read'], 'search')).toBe('context');
    expect(pickProjectFileMode(['search'], 'context')).toBe('search');
    expect(pickProjectFileMode(['context', 'search'], 'search', false)).toBe('context');
    expect(pickProjectFileMode(['search'], 'search', false)).toBeUndefined();
  });

  it('needs file search for the "search" mode only', () => {
    expect(resolveProjectFileDelivery('read', false)).toBe('read');
    expect(resolveProjectFileDelivery('context', false)).toBe('context');
    expect(resolveProjectFileDelivery('search', false)).toBe('unused');
    expect(resolveProjectFileDelivery('search', true)).toBe('search');
  });

  it.each([
    ['application/pdf', 0, true],
    ['image/png', 0, true],
    ['image/svg+xml', 0, false],
    ['text/markdown; charset=utf-8', 0, true],
    ['application/zip', 0, false],
    ['application/msword', 0, false],
    ['application/msword', 10, true],
  ])('reads %s with %i extracted characters on demand: %s', (type, textLength, expected) => {
    expect(canProjectFileUseRead({ type, textLength })).toBe(expected);
  });
});

describe('getProjectFileAccept', () => {
  it('adds the images that can be delivered to the searchable documents', () => {
    const tokens = (getProjectFileAccept() ?? '').split(',');
    expect(tokens).toEqual(expect.arrayContaining(['.pdf', 'text/*', 'image/png', 'image/webp']));
    expect(tokens).not.toContain('image/svg+xml');
    expect(tokens.filter((token) => token.startsWith('image/')).every(isProjectImage)).toBe(true);
  });

  it('keeps to the configured types', () => {
    const accept = (...types: string[]) => getProjectFileAccept(convertStringsToRegex(types));
    expect(accept('^application/pdf$')).toBe('.pdf,application/pdf');
    expect(accept('^application/pdf$', '^image/png$')).toBe('.pdf,application/pdf,image/png');
    /* 絞り込めないときは、何も隠さない。 */
    expect(accept('^application/x-unheard-of$')).toBeUndefined();
  });
});
