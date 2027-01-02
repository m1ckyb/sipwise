import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'https://localhost';
const API_KEY = __ENV.SIPWISE_API_KEY || '';

export const options = {
  insecureSkipTLSVerify: __ENV.INSECURE_TLS === 'true',
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<500'],
  },
  stages: [
    { duration: '30s', target: 50 },
    { duration: '1m', target: 150 },
    { duration: '30s', target: 0 },
  ],
};

export default function () {
  const healthRes = http.get(`${BASE_URL}/api/health`);

  check(healthRes, {
    'health status is 200': (r) => r.status === 200,
    'health payload status ok': (r) => {
      try {
        return r.json('status') === 'ok' && r.json('db') === 'ok';
      } catch {
        return false;
      }
    },
    'health latency < 500ms': (r) => r.timings.duration < 500,
  });

  if (API_KEY) {
    const bacRes = http.get(`${BASE_URL}/api/v1/bac`, {
      headers: { 'x-api-key': API_KEY },
    });
    check(bacRes, {
      'bac status is 200 or 429': (r) => r.status === 200 || r.status === 429,
    });
  }

  sleep(1);
}
