import axios from 'axios';
import { ApiError } from '../../../src/core/errors';
import { HttpClient } from '../../../src/core/http/HttpClient';

jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  return {
    ...actual,
    create: jest.fn(() => ({
      get: jest.fn(),
      post: jest.fn(),
      delete: jest.fn(),
      patch: jest.fn(),
      defaults: { headers: { common: {} } },
    })),
    isAxiosError: actual.isAxiosError,
  };
});

function createAxiosError(
  status: number,
  data: unknown,
  statusText = 'Error'
): Error & { isAxiosError: boolean; response: { status: number; statusText: string; data: unknown } } {
  const error = new Error('Request failed') as Error & {
    isAxiosError: boolean;
    response: { status: number; statusText: string; data: unknown };
  };
  error.isAxiosError = true;
  error.response = { status, statusText, data };
  Object.defineProperty(error, 'isAxiosError', { value: true });
  return error;
}

describe('HttpClient error diagnostics', () => {
  let httpClient: HttpClient;
  let mockAxiosInstance: { get: jest.Mock; post: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    httpClient = new HttpClient();
    httpClient.setRetryConfig({ maxRetries: 0, delayMs: 0 });
    mockAxiosInstance = (axios.create as jest.Mock).mock.results[0]?.value;
  });

  describe('cause extraction', () => {
    it('includes cause in error message when present', async () => {
      const axiosError = createAxiosError(400, {
        code: 'DAML_FAILURE',
        message: 'Contract not found',
        cause: 'The referenced contract does not exist in the active contract set',
      });
      mockAxiosInstance.get.mockRejectedValueOnce(axiosError);

      await expect(httpClient.makeGetRequest('http://test.com/api')).rejects.toThrow(
        /HTTP 400: DAML_FAILURE - Contract not found \(cause: The referenced contract does not exist/
      );
    });

    it('truncates long cause messages at 200 characters', async () => {
      const longCause = 'a'.repeat(250);
      const axiosError = createAxiosError(400, {
        code: 'DAML_FAILURE',
        message: 'Error',
        cause: longCause,
      });
      mockAxiosInstance.get.mockRejectedValueOnce(axiosError);

      try {
        await httpClient.makeGetRequest('http://test.com/api');
        fail('Expected error to be thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError);
        const apiError = error as ApiError;
        expect(apiError.message).toContain(`(cause: ${'a'.repeat(200)}...)`);
        expect(apiError.message).not.toContain('a'.repeat(250));
      }
    });

    it('ignores non-string cause values', async () => {
      const axiosError = createAxiosError(400, {
        code: 'DAML_FAILURE',
        message: 'Error',
        cause: { nested: 'object' },
      });
      mockAxiosInstance.get.mockRejectedValueOnce(axiosError);

      try {
        await httpClient.makeGetRequest('http://test.com/api');
        fail('Expected error to be thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError);
        const apiError = error as ApiError;
        expect(apiError.message).not.toContain('cause:');
      }
    });
  });

  describe('unstructured response bodies', () => {
    it('normalizes a text response into object context and a bounded escaped diagnostic', async () => {
      const responseBody = `Invalid value for: body\n${'x'.repeat(250)}`;
      mockAxiosInstance.get.mockRejectedValueOnce(createAxiosError(400, responseBody, 'Bad Request'));

      let failure: unknown;
      try {
        await httpClient.makeGetRequest('http://test.com/v2/dars/validate');
      } catch (error) {
        failure = error;
      }

      expect(failure).toBeInstanceOf(ApiError);
      const apiError = failure as ApiError;
      expect(apiError.context).toEqual({ body: responseBody });
      expect(apiError.message).toContain('(response body: Invalid value for: body\\n');
      expect(apiError.message).toContain('...');
      expect(apiError.message).not.toContain('x'.repeat(201));
    });

    it('preserves a structured Canton response as the ApiError context', async () => {
      const response = {
        code: 'INVALID_ARGUMENT',
        message: 'Invalid request',
        cause: 'The submitted payload is invalid',
        context: { field: 'commands' },
        body: 'structured metadata',
      };
      mockAxiosInstance.get.mockRejectedValueOnce(createAxiosError(400, response, 'Bad Request'));

      let failure: unknown;
      try {
        await httpClient.makeGetRequest('http://test.com/api');
      } catch (error) {
        failure = error;
      }

      expect(failure).toBeInstanceOf(ApiError);
      const apiError = failure as ApiError;
      expect(apiError.context).toBe(response);
      expect(apiError.message).not.toContain('response body:');
    });
  });

  describe('context extraction', () => {
    it('includes context summary in error message', async () => {
      const axiosError = createAxiosError(400, {
        code: 'DAML_FAILURE',
        message: 'Error',
        context: {
          contractId: 'abc123',
          templateId: 'Module:Template',
        },
      });
      mockAxiosInstance.get.mockRejectedValueOnce(axiosError);

      await expect(httpClient.makeGetRequest('http://test.com/api')).rejects.toThrow(
        /\[context: contractId=abc123, templateId=Module:Template\]/
      );
    });

    it('limits context to first 3 keys', async () => {
      const axiosError = createAxiosError(400, {
        code: 'DAML_FAILURE',
        message: 'Error',
        context: {
          key1: 'value1',
          key2: 'value2',
          key3: 'value3',
          key4: 'value4',
          key5: 'value5',
        },
      });
      mockAxiosInstance.get.mockRejectedValueOnce(axiosError);

      try {
        await httpClient.makeGetRequest('http://test.com/api');
        fail('Expected error to be thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError);
        const apiError = error as ApiError;
        expect(apiError.message).toContain('key1=value1');
        expect(apiError.message).toContain('key2=value2');
        expect(apiError.message).toContain('key3=value3');
        expect(apiError.message).not.toContain('key4');
        expect(apiError.message).not.toContain('key5');
      }
    });

    it('truncates long context values at 50 characters with ellipsis', async () => {
      const longValue = 'x'.repeat(100);
      const axiosError = createAxiosError(400, {
        code: 'DAML_FAILURE',
        message: 'Error',
        context: { longKey: longValue },
      });
      mockAxiosInstance.get.mockRejectedValueOnce(axiosError);

      try {
        await httpClient.makeGetRequest('http://test.com/api');
        fail('Expected error to be thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError);
        const apiError = error as ApiError;
        expect(apiError.message).toContain(`longKey=${'x'.repeat(50)}...`);
        expect(apiError.message).not.toContain('x'.repeat(100));
      }
    });

    it('ignores arrays as context', async () => {
      const axiosError = createAxiosError(400, {
        code: 'DAML_FAILURE',
        message: 'Error',
        context: ['item1', 'item2'],
      });
      mockAxiosInstance.get.mockRejectedValueOnce(axiosError);

      try {
        await httpClient.makeGetRequest('http://test.com/api');
        fail('Expected error to be thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError);
        const apiError = error as ApiError;
        expect(apiError.message).not.toContain('[context:');
      }
    });

    it('handles null context values', async () => {
      const axiosError = createAxiosError(400, {
        code: 'DAML_FAILURE',
        message: 'Error',
        context: { nullValue: null },
      });
      mockAxiosInstance.get.mockRejectedValueOnce(axiosError);

      try {
        await httpClient.makeGetRequest('http://test.com/api');
        fail('Expected error to be thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError);
        const apiError = error as ApiError;
        expect(apiError.message).toContain('nullValue=null');
      }
    });

    it('handles undefined context values', async () => {
      const axiosError = createAxiosError(400, {
        code: 'DAML_FAILURE',
        message: 'Error',
        context: { undefinedValue: undefined },
      });
      mockAxiosInstance.get.mockRejectedValueOnce(axiosError);

      try {
        await httpClient.makeGetRequest('http://test.com/api');
        fail('Expected error to be thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError);
        const apiError = error as ApiError;
        expect(apiError.message).toContain('undefinedValue=undefined');
      }
    });

    it('serializes object context values as JSON', async () => {
      const axiosError = createAxiosError(400, {
        code: 'DAML_FAILURE',
        message: 'Error',
        context: { nested: { foo: 'bar' } },
      });
      mockAxiosInstance.get.mockRejectedValueOnce(axiosError);

      try {
        await httpClient.makeGetRequest('http://test.com/api');
        fail('Expected error to be thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError);
        const apiError = error as ApiError;
        expect(apiError.message).toContain('nested={"foo":"bar"}');
      }
    });

    it('handles non-serializable context values gracefully', async () => {
      const circular: Record<string, unknown> = {};
      circular['self'] = circular;

      const axiosError = createAxiosError(400, {
        code: 'DAML_FAILURE',
        message: 'Error',
        context: { circular },
      });
      mockAxiosInstance.get.mockRejectedValueOnce(axiosError);

      try {
        await httpClient.makeGetRequest('http://test.com/api');
        fail('Expected error to be thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError);
        const apiError = error as ApiError;
        expect(apiError.message).toContain('circular=[Object]');
      }
    });

    it('handles empty context object', async () => {
      const axiosError = createAxiosError(400, {
        code: 'DAML_FAILURE',
        message: 'Error',
        context: {},
      });
      mockAxiosInstance.get.mockRejectedValueOnce(axiosError);

      try {
        await httpClient.makeGetRequest('http://test.com/api');
        fail('Expected error to be thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError);
        const apiError = error as ApiError;
        expect(apiError.message).not.toContain('[context:');
      }
    });
  });

  describe('combined cause and context', () => {
    it('includes both cause and context when present', async () => {
      const axiosError = createAxiosError(400, {
        code: 'DAML_FAILURE',
        message: 'Contract not found',
        cause: 'The contract was archived',
        context: { contractId: 'xyz789' },
      });
      mockAxiosInstance.get.mockRejectedValueOnce(axiosError);

      await expect(httpClient.makeGetRequest('http://test.com/api')).rejects.toThrow(
        /HTTP 400: DAML_FAILURE - Contract not found \(cause: The contract was archived\) \[context: contractId=xyz789\]/
      );
    });
  });
});
