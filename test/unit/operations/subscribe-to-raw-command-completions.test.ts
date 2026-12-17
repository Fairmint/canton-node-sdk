import {
  SubscribeToRawCommandCompletions,
  type SubscribeToRawCommandCompletionsParams,
} from '../../../src/clients/ledger-json-api/operations/v2/commands/subscribe-to-raw-command-completions';
import { type RawCompletionFrame } from '../../../src/clients/ledger-json-api/operations/v2/commands/subscribe-to-raw-completions';
import { ValidationError } from '../../../src/core/errors';

const mockConnect = jest.fn();

jest.mock('../../../src/core/ws/WebSocketClient', () => ({
  WebSocketClient: class {
    public connect(...args: unknown[]): unknown {
      return mockConnect(...args);
    }
  },
}));

interface Handlers {
  onMessage: (message: unknown, rawText?: string) => void;
  onClose?: (code: number, reason: string) => void;
}

function respondWith(texts: string[], closeCode = 1000): void {
  mockConnect.mockImplementation(async (_path: string, _request: unknown, handlers: Handlers): Promise<unknown> => {
    for (const text of texts) handlers.onMessage(JSON.parse(text), text);
    handlers.onClose?.(closeCode, '');
    return Promise.resolve({ close: jest.fn(), isConnected: () => false, getConnectionState: () => 3 });
  });
}

const PARAMS: Omit<SubscribeToRawCommandCompletionsParams, 'onFrame'> = { parties: [], beginExclusive: 10 };

const OF_TA =
  '{"completionResponse":{"Completion":{"value":{"commandId":"c1","updateId":"1220aa","userId":"ta-service",' +
  '"actAs":["Alice::1","Bob::1"],"submissionId":"s1","offset":11,"paidTrafficCost":7,"traceContext":null,' +
  '"synchronizerTime":{"synchronizerId":"sync::1","recordTime":"2026-11-02T10:00:00Z"}}}}}';
const OF_OTHER =
  '{"completionResponse":{"Completion":{"value":{"commandId":"c2","status":{"code":6,"message":"DUPLICATE_COMMAND",' +
  '"details":[]},"userId":"wallet","actAs":["Carol::1"],"offset":12,"paidTrafficCost":null,' +
  '"synchronizerTime":{"synchronizerId":"sync::1","recordTime":"2026-11-02T10:00:01Z"}}}}}';
const CHECKPOINT = '{"completionResponse":{"OffsetCheckpoint":{"value":{"offset":20,"synchronizerTimes":[]}}}}';

describe('SubscribeToRawCommandCompletions', () => {
  beforeEach(() => {
    mockConnect.mockReset();
  });

  it('sends no user and the parties exactly (none: every party) to /v2/commands/command-completions', async () => {
    respondWith([]);
    const client = { buildPartyList: jest.fn(), getUserId: jest.fn() };

    await new SubscribeToRawCommandCompletions(client as never).connect({ ...PARAMS, onFrame: jest.fn() }).done;

    expect(mockConnect).toHaveBeenCalledWith(
      '/v2/commands/command-completions',
      { parties: [], beginExclusive: 10 },
      expect.any(Object),
      expect.objectContaining({ idleTimeoutMs: 0 })
    );
    expect(client.buildPartyList).not.toHaveBeenCalled();
    expect(client.getUserId).not.toHaveBeenCalled();
  });

  it("delivers every user's completions and the checkpoints exactly", async () => {
    respondWith([OF_TA, OF_OTHER, CHECKPOINT]);
    const frames: RawCompletionFrame[] = [];

    const stream = new SubscribeToRawCommandCompletions({} as never).connect({
      ...PARAMS,
      onFrame: (frame) => void frames.push(frame),
    });

    await expect(stream.done).resolves.toEqual({ reason: 'completed', lastOffset: 20, closeCode: 1000 });
    expect(frames.map((f) => [f.kind, f.offset])).toEqual([
      ['Completion', 11],
      ['Completion', 12],
      ['OffsetCheckpoint', 20],
    ]);
    expect(frames.map((f) => f.text)).toEqual([OF_TA, OF_OTHER, CHECKPOINT]);
  });

  it('rejects a completion whose offset does not follow the previous frame', async () => {
    respondWith([OF_OTHER, OF_TA]);

    await expect(
      new SubscribeToRawCommandCompletions({} as never).connect({ ...PARAMS, onFrame: jest.fn() }).done
    ).rejects.toMatchObject({ reason: 'out-of-order', offset: 11, previousOffset: 12 });
  });

  it.each([
    ['an empty party', { parties: [''] }],
    ['missing parties', { parties: undefined }],
    ['a missing beginExclusive', { beginExclusive: undefined }],
  ])('throws a ValidationError for %s', (_name, override) => {
    const params = { ...PARAMS, ...override, onFrame: jest.fn() } as unknown as SubscribeToRawCommandCompletionsParams;
    expect(() => new SubscribeToRawCommandCompletions({} as never).connect(params)).toThrow(ValidationError);
    expect(mockConnect).not.toHaveBeenCalled();
  });
});
