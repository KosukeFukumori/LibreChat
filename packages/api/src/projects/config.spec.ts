import { getPublicProjectsConfig } from './config';

const summary = { provider: 'Small', model: 'small-model', prompt: 'Our prompt', maxLength: 120 };

describe('getPublicProjectsConfig', () => {
  it('tells the client that summaries can be made, but not how', () => {
    const projects = { maxFiles: 9, files: { read: { maxPages: 3 }, maxFileSizeMB: 5, summary } };

    const result = getPublicProjectsConfig({ projects } as never);

    expect(result).toEqual({
      maxFiles: 9,
      files: { maxFileSizeMB: 5, summary: { maxLength: 120 } },
    });
  });

  it('leaves the summary out while it is switched off', () => {
    const files = { summary: { ...summary, enabled: false } };

    expect(getPublicProjectsConfig({ projects: { files } } as never)).toEqual({ files: {} });
  });

  it('passes on a config without files, and none', () => {
    expect(getPublicProjectsConfig({ projects: { maxFiles: 9 } } as never)).toEqual({
      maxFiles: 9,
    });
    expect(getPublicProjectsConfig(undefined)).toBeUndefined();
  });
});
