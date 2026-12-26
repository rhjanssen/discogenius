import { cleanup, render, screen } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProviderContext, type ThemeProviderState } from '@/providers/themeContext';
import type { UnmappedFile } from './UnmappedFilesPage';

const LIGHT_THEME = {
  theme: 'light',
  setTheme: () => undefined,
  isDarkMode: false,
  accentColor: 'orange',
  setAccentColor: () => undefined,
  artworkColors: 'both',
  setArtworkColors: () => undefined,
  seekBarShape: 'bars',
  setSeekBarShape: () => undefined,
  brandKeyColor: null,
  setBrandKeyColor: () => undefined,
} satisfies ThemeProviderState;

const mockApi = vi.hoisted(() => ({
  getUnmappedFiles: vi.fn(),
  actionUnmappedFile: vi.fn(),
  bulkActionUnmappedFiles: vi.fn(),
}));

vi.mock('@/services/api', () => ({ api: mockApi }));
vi.mock('@/hooks/useGlobalEvents', () => ({ useGlobalEvents: () => null }));
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('./ManualImportModal', () => ({ default: () => null }));

import UnmappedFilesPage from './UnmappedFilesPage';

function renderPage(items: UnmappedFile[]) {
  mockApi.getUnmappedFiles.mockResolvedValue({
    items,
    candidates: {},
    limit: 100,
    offset: 0,
    hasMore: false,
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <FluentProvider theme={webLightTheme}>
      <ThemeProviderContext.Provider value={LIGHT_THEME}>
        <QueryClientProvider client={queryClient}>
          <UnmappedFilesPage />
        </QueryClientProvider>
      </ThemeProviderContext.Provider>
    </FluentProvider>,
  );
}

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', {
    writable: true,
    configurable: true,
    value: 1440,
  });
  vi.clearAllMocks();
});

afterEach(cleanup);

describe('UnmappedFilesPage quality badges', () => {
  it('renders QualityBadge with probed file quality tooltip instead of a plain Format row', async () => {
    renderPage([
      {
        id: 1,
        file_path: '/music/Artist/Track.flac',
        relative_path: 'Artist/Track.flac',
        library_root: 'music',
        filename: 'Track.flac',
        extension: 'flac',
        file_size: 40_000_000,
        duration: 210,
        codec: 'flac',
        bit_depth: 24,
        sample_rate: 96000,
        audio_quality: 'HIRES_LOSSLESS',
        detected_artist: 'Dinah Washington',
        detected_album: null,
        detected_track: 'Teach Me Tonight',
        ignored: false,
      },
    ]);

    const badge = await screen.findByRole('img', { name: 'MAX' });
    expect(badge).toBeInTheDocument();
    expect(screen.queryByText('Format')).toBeNull();
    const tooltip = screen.getByRole('tooltip', { hidden: true });
    expect(tooltip).toHaveTextContent('24 Bit · 96 kHz · FLAC');
    expect(badge).toHaveAttribute('aria-describedby', tooltip.id);
    expect(screen.getAllByText('24 Bit · 96 kHz · FLAC')).toEqual([tooltip]);
  });

  it('falls back to Format text when audio_quality is absent or unknown', async () => {
    renderPage([
      {
        id: 2,
        file_path: '/music/Artist/Loose.mp3',
        relative_path: 'Artist/Loose.mp3',
        library_root: 'music',
        filename: 'Loose.mp3',
        extension: 'mp3',
        file_size: 8_000_000,
        duration: 190,
        codec: 'mp3',
        bitrate: 320000,
        audio_quality: null,
        detected_artist: 'The Seekers',
        detected_album: null,
        detected_track: 'Rattler',
        ignored: false,
      },
    ]);

    expect(await screen.findByText('320 kbps · MP3')).toBeInTheDocument();
    expect(screen.getByText('Format')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'NORMAL' })).toBeNull();
  });
});
