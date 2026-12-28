import { buildStartupSettings } from './startup';

const options = {
  env: {},
  cloudFront: null,
  sharedLinksEnabled: false,
  sharePointFilePickerEnabled: false,
};

describe('buildStartupSettings', () => {
  it('sends the public projects config, without how files are read or summarized', () => {
    const summary = {
      provider: 'Small',
      model: 'small-model',
      prompt: 'Our prompt',
      maxLength: 90,
    };
    const projects = { maxFiles: 9, files: { read: { maxPages: 3 }, maxFileSizeMB: 5, summary } };

    const settings = buildStartupSettings({ projects } as never, options);

    expect(settings.projects).toEqual({
      maxFiles: 9,
      files: { maxFileSizeMB: 5, summary: { maxLength: 90 } },
    });
  });
});
