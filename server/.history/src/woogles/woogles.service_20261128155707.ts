import { Injectable, NotFoundException } from '@nestjs/common';
import axios from 'axios';

const GCG_URL = 'https://woogles.io/api/analysis_service.AnalysisService/GetAnalysisResult';
const RECENT_GAMES_URL = 'https://woogles.io/api/game_service.GameMetadataService/GetRecentGames';
const EDITOR_GAMES_URL = 'https://woogles.io/api/omgwords_service.GameEventService/GetGamesForEditor';
const AUTOCOMPLETE_URL = 'https://woogles.io/api/user_service.AutocompleteService/GetCompletion';
const COLLECTIONS_FOR_GAME_URL = 'https://woogles.io/api/collections_service.CollectionsService/GetCollectionsForGame';

const COORD_RE = /^(?:\d{1,2}[A-Za-z]|[A-Za-z]\d{1,2})$/;
const MISTAKE_SIZES = new Set(['MEDIUM', 'LARGE']);
const DEFAULT_LEXICON = 'OSPS52';
const DEFAULT_NUM_GAMES = 60;
const DEFAULT_MIN_GAP = 10;
const DEFAULT_MAX_AGE_DAYS = 10;
const FETCH_CONCURRENCY = 1;
const EDITOR_GAMES_MAX_LIMIT = 50;
const MAX_RETRIES_ON_RATE_LIMIT = 3;
const RETRY_BASE_DELAY_MS = 500;

interface WordEntry {
  index: number;
  coordinates: string;
  points: number;
  word: string;
  freeLetters: string;
  evaluate: number;
}

export interface MistakePuzzle {
  letters: string;
  words: WordEntry[];
  solution: WordEntry;
  metadata: {
    playerName: string;
    gameId: string;
    gameDate: string;
    gameLink: string;
    opponentName?: string;
    collection?: string;
  };
}

interface GameRef {
  gameId: string;
  createdAt: string;
}

interface GetMistakesOptions {
  numGames?: number;
  lexicon?: string;
  opponent?: string;
  minGap?: number;
  maxAgeDays?: number;
}

@Injectable()
export class WooglesService {
  async getGame(gameId: string): Promise<{ turns: unknown[] }> {
    const { data } = await axios.post(GCG_URL, { gameId });

    if (!data?.found || !data?.result?.turns) {
      throw new NotFoundException('Nie znaleziono partii na woogles.io');
    }

    return data.result;
  }

  async getMistakesForPlayer(username: string, options: GetMistakesOptions = {}): Promise<MistakePuzzle[]> {
    const numGames = options.numGames ?? DEFAULT_NUM_GAMES;
    const lexicon = options.lexicon ?? DEFAULT_LEXICON;
    const opponent = options.opponent;
    const minGap = options.minGap ?? DEFAULT_MIN_GAP;
    const maxAgeDays = options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS;

    const [recentGameRefs, editorGameRefs] = await Promise.all([
      this.fetchRecentGameIds(username, numGames, lexicon, opponent),
      this.fetchEditorGameIds(username, numGames, lexicon, opponent),
    ]);

    const seen = new Set<string>();
    let gameRefs: GameRef[] = [];
    for (const ref of [...recentGameRefs, ...editorGameRefs]) {
      if (seen.has(ref.gameId)) continue;
      seen.add(ref.gameId);
      gameRefs.push(ref);
    }

    if (maxAgeDays > 0) {
      const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
      gameRefs = gameRefs.filter((ref) => new Date(ref.createdAt).getTime() >= cutoff);
    }

    gameRefs.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    const puzzles: MistakePuzzle[] = [];
    for (let i = 0; i < gameRefs.length; i += FETCH_CONCURRENCY) {
      const batch = gameRefs.slice(i, i + FETCH_CONCURRENCY);
      const analyses = await Promise.all(batch.map((ref) => this.fetchAnalysis(ref)));

      const gamePuzzlesList = analyses
        .filter((entry) => !!entry)
        .map((entry) => ({
          gameId: entry.gameId,
          gamePuzzles: this.extractPuzzlesFromGame(entry.analysis, entry.gameId, entry.createdAt, minGap),
        }))
        .filter((g) => g.gamePuzzles.length > 0);

      await Promise.all(
        gamePuzzlesList.map(async (g) => {
          const collectionTitle = await this.fetchCollectionTitle(g.gameId);
          g.gamePuzzles.forEach((p) => {
            p.metadata.collection = collectionTitle;
          });
        }),
      );

      for (const g of gamePuzzlesList) {
        puzzles.push(...g.gamePuzzles);
      }
    }

    return puzzles;
  }

  private async fetchRecentGameIds(
    username: string,
    numGames: number,
    lexicon?: string,
    opponent?: string,
  ): Promise<GameRef[]> {
    try {
      const data = await this.postWithRetry(RECENT_GAMES_URL, { username, numGames });
      const games: any[] = data?.game_info ?? [];

      return games
        .filter((game) => !lexicon || game.game_request?.lexicon === lexicon)
        .filter((game) => !opponent || (game.players ?? []).some((p: any) => p.nickname === opponent))
        .map((game) => ({ gameId: game.game_id, createdAt: game.created_at }));
    } catch {
      return [];
    }
  }

  private async resolveUserId(username: string): Promise<string | null> {
    try {
      const data = await this.postWithRetry(AUTOCOMPLETE_URL, { prefix: username });
      const users: any[] = data?.users ?? [];
      const match = users.find((u) => u.username?.toLowerCase() === username.toLowerCase());
      return match?.uuid ?? null;
    } catch {
      return null;
    }
  }

  private async fetchEditorGameIds(
    username: string,
    limit: number,
    lexicon?: string,
    opponent?: string,
  ): Promise<GameRef[]> {
    const userId = await this.resolveUserId(username);
    if (!userId) return [];

    try {
      const data = await this.postWithRetry(EDITOR_GAMES_URL, { userId, limit: Math.min(limit, EDITOR_GAMES_MAX_LIMIT) });
      const games: any[] = data?.games ?? [];

      return games
        .filter((game) => !lexicon || game.lexicon === lexicon)
        .filter((game) => !opponent || (game.players_info ?? []).some((p: any) => p.nickname === opponent))
        .map((game) => ({ gameId: game.game_id, createdAt: game.created_at }));
    } catch {
      return [];
    }
  }

  private async fetchAnalysis(ref: GameRef): Promise<{ gameId: string; createdAt: string; analysis: any } | null> {
    try {
      const data = await this.postWithRetry(GCG_URL, { gameId: ref.gameId });
      return { gameId: ref.gameId, createdAt: ref.createdAt, analysis: data };
    } catch {
      return null;
    }
  }

  private async fetchCollectionTitle(gameId: string): Promise<string | undefined> {
    try {
      const data = await this.postWithRetry(COLLECTIONS_FOR_GAME_URL, { gameId });
      const collections: any[] = data?.collections ?? [];
      return collections[0]?.title || undefined;
    } catch {
      return undefined;
    }
  }

  private async postWithRetry(url: string, body: unknown): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      try {
        const { data } = await axios.post(url, body);
        return data;
      } catch (err) {
        const status = axios.isAxiosError(err) ? err.response?.status : undefined;
        if (status === 429 && attempt < MAX_RETRIES_ON_RATE_LIMIT) {
          await new Promise((resolve) => setTimeout(resolve, RETRY_BASE_DELAY_MS * 2 ** attempt));
          continue;
        }
        throw err;
      }
    }
  }

  private parseMove(moveStr: string | undefined): [string, string] {
    const trimmed = (moveStr ?? '').trim();
    const spaceIdx = trimmed.indexOf(' ');
    if (spaceIdx === -1) return ['', trimmed];
    const coord = trimmed.slice(0, spaceIdx);
    const rest = trimmed.slice(spaceIdx + 1);
    return COORD_RE.test(coord) ? [coord, rest] : ['', trimmed];
  }

  private qualifiesAsMistake(turn: any, minGap: number): boolean {
    if (!MISTAKE_SIZES.has(turn.mistake_size)) return false;
    const plays: any[] = turn.top_sim_plays ?? [];
    if (plays.length < 2) return true;
    const topScore = plays[0]?.score ?? 0;
    return plays.slice(1).every((p) => topScore - (p?.score ?? 0) >= minGap);
  }

  private buildWordEntry(index: number, coordinates: string, word: string, points: number): WordEntry {
    return { index, coordinates, points, word, freeLetters: '', evaluate: points };
  }

  private extractPuzzlesFromGame(analysis: any, gameId: string, gameDate: string, minGap: number): MistakePuzzle[] {
    const puzzles: MistakePuzzle[] = [];
    const history: WordEntry[] = [];
    let nextIndex = 1;

    const turns: any[] = analysis?.result?.turns ?? [];
    const gameUrl = `https://woogles.io/game/${gameId}`;

    const playerNamesByIndex = new Map<number, string>();
    for (const turn of turns) {
      if (!playerNamesByIndex.has(turn.player_index)) {
        playerNamesByIndex.set(turn.player_index, turn.player_name);
      }
    }

    for (const turn of turns) {
      if (this.qualifiesAsMistake(turn, minGap)) {
        const bestPlay = (turn.top_sim_plays ?? [])[0];
        if (bestPlay) {
          const [solCoord, solWord] = this.parseMove(bestPlay.move_description);
          const solution = this.buildWordEntry(nextIndex, solCoord, solWord, bestPlay.score ?? 0);
          if (solution.points > 0) {
            const opponentIndex = turn.player_index === 0 ? 1 : 0;
            puzzles.push({
              letters: turn.rack ?? '',
              words: history.map((w) => ({ ...w })),
              solution,
              metadata: {
                playerName: turn.player_name,
                gameId,
                gameDate,
                gameLink: `${gameUrl}?turn=${turn.turn_number}`,
                opponentName: playerNamesByIndex.get(opponentIndex),
              },
            });
          }
        }
      }

      const [playedCoord, playedWord] = this.parseMove(turn.played_move);
      if (playedCoord) {
        history.push(this.buildWordEntry(nextIndex, playedCoord, playedWord, turn.played_score ?? 0));
        nextIndex += 1;
      }
    }

    return puzzles;
  }
}
