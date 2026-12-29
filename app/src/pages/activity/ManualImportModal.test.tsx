import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UnmappedFile } from './UnmappedFilesPage';

const mockApi = vi.hoisted(() => ({
  search: vi.fn(),
  suggestUnmappedFiles: vi.fn(),
  getManualImportLibraries: vi.fn(),
  getCanonicalManualImportRelease: vi.fn(),
  identifyUnmappedFiles: vi.fn(),
  canonicalManualImport: vi.fn(),
  canonicalManualVideoImport: vi.fn(),
  request: vi.fn(),
}));

const mockToast = vi.hoisted(() => vi.fn());

vi.mock('@/services/api', () => ({ api: mockApi }));
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ toast: mockToast }) }));

import ManualImportModal from './ManualImportModal';

function makeFile(overrides: Partial<UnmappedFile> = {}): UnmappedFile {
  return {
    id: 1,
    file_path: '/music/Loose/Teach Me Tonight.flac',
    relative_path: 'Loose/Teach Me Tonight.flac',
    library_root: 'music',
    filename: 'Teach Me Tonight.flac',
    extension: 'flac',
    file_size: 20_000_000,
    duration: 185,
    detected_artist: 'Dinah Washington',
    detected_album: null,
    detected_track: 'Teach Me Tonight',
    ignored: false,
    ...overrides,
  };
}

function renderModal(initialFile: UnmappedFile, allFiles: UnmappedFile[] = [initialFile]) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <FluentProvider theme={webLightTheme}>
      <QueryClientProvider client={queryClient}>
        <ManualImportModal
          isOpen
          onClose={vi.fn()}
          initialFile={initialFile}
          allFiles={allFiles}
        />
      </QueryClientProvider>
    </FluentProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.getManualImportLibraries.mockResolvedValue([
    { id: 1, name: 'Music', rootPath: '/music', qualityProfile: 'lossless' },
  ]);
  mockApi.search.mockResolvedValue({ results: { albums: [] } });
  mockApi.suggestUnmappedFiles.mockResolvedValue({ groups: [] });
  mockApi.request.mockResolvedValue([]);
  mockApi.identifyUnmappedFiles.mockResolvedValue({ mappedTracks: {} });
  mockApi.canonicalManualImport.mockResolvedValue({ message: 'Imported' });
});

afterEach(cleanup);

describe('ManualImportModal', () => {
  it.each([
    {
      artist: 'Dinah Washington',
      track: 'Teach Me Tonight',
      expected: 'Dinah Washington Teach Me Tonight',
    },
    {
      artist: 'The Seekers',
      track: 'Rattler',
      expected: 'The Seekers Rattler',
    },
  ])('falls back to artist and track title search query when album tag is absent ($expected)', async ({ artist, track, expected }) => {
    const file = makeFile({
      detected_artist: artist,
      detected_album: null,
      detected_track: track,
      filename: `${track}.flac`,
      relative_path: `Loose/${track}.flac`,
    });

    renderModal(file);

    const searchInput = await screen.findByPlaceholderText('Search for the correct album edition...');
    expect(searchInput).toHaveValue(expected);
    await waitFor(() => {
      expect(mockApi.search).toHaveBeenCalledWith(
        expected,
        ['albums'],
        10,
        undefined,
        { artist },
      );
    });
  });

  it('keeps searching by album title when detected_album is present', async () => {
    const file = makeFile({
      detected_artist: 'Dinah Washington',
      detected_album: 'Dinah Jams',
      detected_track: 'Teach Me Tonight',
    });

    renderModal(file);

    await waitFor(() => {
      expect(mockApi.search).toHaveBeenCalledWith(
        'Dinah Jams',
        ['albums'],
        10,
        undefined,
        { artist: 'Dinah Washington' },
      );
    });
  });

  it('loads ranked suggestions on open and applies pre-mapped tracks in one click', async () => {
    const file1 = makeFile({ id: 1, filename: 'Teach Me Tonight.flac', relative_path: 'Loose/Teach Me Tonight.flac' });
    const file2 = makeFile({
      id: 2,
      filename: 'Mystery.flac',
      relative_path: 'Loose/Mystery.flac',
      detected_artist: 'Unknown',
      detected_track: 'Mystery',
    });

    mockApi.suggestUnmappedFiles.mockResolvedValue({
      groups: [
        {
          groupKey: 'loose:dinah-washington',
          fileIds: [1, 2],
          inferredArtist: 'Dinah Washington',
          inferredAlbum: null,
          suggestions: [
            {
              albumId: 10,
              albumMbid: 'rg-mbid-1',
              editionId: 20,
              editionMbid: 'ed-mbid-1',
              artistName: 'Dinah Washington',
              albumTitle: 'Dinah Jams',
              releaseDate: '1954-11-01',
              score: 94,
              confidence: 'high',
              matchedTracks: [
                { fileId: 1, trackId: 101, trackTitle: 'Teach Me Tonight', score: 0.96 },
              ],
              reason: 'Matched artist and track title in local catalog',
            },
          ],
        },
      ],
    });
    mockApi.request.mockResolvedValue([
      { id: 20, mbid: 'ed-mbid-1', title: 'Dinah Jams', track_count: 2 },
    ]);
    mockApi.getCanonicalManualImportRelease.mockResolvedValue({
      id: 20,
      mbid: 'ed-mbid-1',
      title: 'Dinah Jams',
      tracks: [
        { id: 101, mbid: 'tr-1', position: 1, mediumPosition: 1, title: 'Teach Me Tonight', durationMs: 185000 },
        { id: 102, mbid: 'tr-2', position: 2, mediumPosition: 1, title: 'Other Song', durationMs: 170000 },
      ],
    });

    renderModal(file1, [file1, file2]);

    await waitFor(() => {
      expect(mockApi.suggestUnmappedFiles).toHaveBeenCalledWith([2, 1], 'Loose');
    });

    expect(await screen.findByText('Dinah Jams')).toBeTruthy();
    expect(screen.getByText('High confidence')).toBeTruthy();
    expect(screen.getByText('94% match')).toBeTruthy();
    expect(screen.getByText('Matched artist and track title in local catalog')).toBeTruthy();
    expect(screen.getByText('Matched track: Teach Me Tonight')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Apply match Dinah Jams by Dinah Washington' }));

    await waitFor(() => {
      expect(mockApi.getCanonicalManualImportRelease).toHaveBeenCalledWith('ed-mbid-1');
    });
    expect(mockApi.identifyUnmappedFiles).not.toHaveBeenCalled();

    const matchedSelect = await screen.findByLabelText('Track match for Teach Me Tonight.flac');
    expect(matchedSelect).toHaveValue('101');
    expect(screen.getByLabelText('Select Teach Me Tonight.flac')).toBeChecked();
    expect(screen.getByLabelText('Select Mystery.flac')).not.toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: 'Import selected' }));

    await waitFor(() => {
      expect(mockApi.canonicalManualImport).toHaveBeenCalledWith({
        libraryId: 1,
        editionId: 20,
        mappings: [{ unmappedFileId: 1, trackId: 101 }],
      });
    });
  });

  it('keeps manual search working when suggestUnmappedFiles fails', async () => {
    const file = makeFile();
    mockApi.suggestUnmappedFiles.mockRejectedValue(new Error('Service unavailable'));
    mockApi.search.mockResolvedValue({
      results: {
        albums: [
          { id: 'album-1', name: 'Fallback Album', artist_name: 'Dinah Washington' },
        ],
      },
    });

    renderModal(file);

    expect(await screen.findByText('Fallback Album')).toBeTruthy();
    expect(await screen.findByText('Suggestions are unavailable. Use search below to match manually.')).toBeTruthy();
    expect(mockToast).not.toHaveBeenCalled();
  });

  it('shows group labels when suggestions span multiple groups', async () => {
    const file1 = makeFile({ id: 1, filename: 'Teach Me Tonight.flac', relative_path: 'Loose/Teach Me Tonight.flac' });
    const file2 = makeFile({
      id: 2,
      filename: 'Rattler.flac',
      relative_path: 'Loose/Rattler.flac',
      detected_artist: 'The Seekers',
      detected_track: 'Rattler',
    });

    mockApi.suggestUnmappedFiles.mockResolvedValue({
      groups: [
        {
          groupKey: 'g1',
          fileIds: [1],
          inferredArtist: 'Dinah Washington',
          inferredAlbum: 'Dinah Jams',
          suggestions: [
            {
              albumId: 10,
              albumMbid: 'rg-1',
              editionId: 20,
              editionMbid: 'ed-1',
              artistName: 'Dinah Washington',
              albumTitle: 'Dinah Jams',
              releaseDate: '1954',
              score: 88,
              confidence: 'medium',
              matchedTracks: [{ fileId: 1, trackId: 101, trackTitle: 'Teach Me Tonight', score: 0.9 }],
              reason: 'Track title match',
            },
          ],
        },
        {
          groupKey: 'g2',
          fileIds: [2],
          inferredArtist: 'The Seekers',
          inferredAlbum: null,
          suggestions: [
            {
              albumId: 11,
              albumMbid: 'rg-2',
              editionId: 21,
              editionMbid: 'ed-2',
              artistName: 'The Seekers',
              albumTitle: 'The Seekers Collection',
              releaseDate: '1965',
              score: 62,
              confidence: 'low',
              matchedTracks: [{ fileId: 2, trackId: 201, trackTitle: 'Rattler', score: 0.78 }],
              reason: 'Weak title match',
            },
          ],
        },
      ],
    });

    renderModal(file1, [file1, file2]);

    expect(await screen.findByText('Dinah Washington · Dinah Jams')).toBeTruthy();
    expect(screen.getByText('The Seekers')).toBeTruthy();
    expect(screen.getByText('Medium confidence')).toBeTruthy();
    expect(screen.getByText('Low confidence')).toBeTruthy();
  });
});
