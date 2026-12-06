export interface ProviderEpisode {
  id: number;
  number: number;
  title: string | null;
  runtimeMinutes: number | null;
}

export interface DvdEpisodeGroup {
  id: string;
  discs: readonly {
    name: string;
    episodes: readonly { id: number; seasonNumber: number; order: number }[];
  }[];
}

export interface ProviderSeason {
  id: number;
  locale: string;
  episodes: readonly ProviderEpisode[];
  dvdGroups: readonly DvdEpisodeGroup[] | null;
}

export interface TvSeasonProvider {
  getSeasonRoster(showId: number, seasonNumber: number): Promise<ProviderSeason>;
}
