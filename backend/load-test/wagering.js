import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

const API_URLS = (__ENV.API_URLS ||
  'http://projeto_junglegaming-app-1:3000,http://jungle-api-2:3000,http://jungle-api-3:3000'
).split(',');

const VUS = Number(__ENV.VUS || 20);
const DURATION = __ENV.DURATION || '60s';

const duracaoAposta = new Trend('wager_duration', true);
const falhasAposta = new Rate('wager_failures');
const apostasEnviadas = new Counter('wager_requests');

export const options = {
  scenarios: {
    carga_apostas: {
      executor: 'constant-vus',
      vus: VUS,
      duration: DURATION,
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    wager_failures: ['rate<0.01'],
    wager_duration: ['p(95)<2000'],
  },
};

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function apiUrl(indice) {
  return API_URLS[indice % API_URLS.length].replace(/\/$/, '');
}

export function setup() {
  if (!Number.isInteger(VUS) || VUS < 1) {
    throw new Error('VUS precisa ser um inteiro maior que zero.');
  }

  if (API_URLS.length !== 3) {
    throw new Error('O teste espera exatamente três URLs de API.');
  }

  const carteiras = [];

  for (let i = 0; i < VUS; i++) {
    const playerId = uuid();
    const resposta = http.post(
      `${apiUrl(i)}/wallets`,
      JSON.stringify({
        playerId,
        initialBalance: {
          amount: '1000000.00',
          currency: 'BRL',
        },
      }),
      {
        headers: { 'Content-Type': 'application/json' },
        tags: { etapa: 'preparacao' },
      },
    );

    const sucesso = check(resposta, {
      'carteira criada com HTTP 201': (r) => r.status === 201,
    });

    if (!sucesso) {
      throw new Error(
        `Falha ao criar carteira ${i + 1}: HTTP ${resposta.status} - ${resposta.body}`,
      );
    }

    const carteira = JSON.parse(resposta.body);

    carteiras.push({
      playerId,
      walletId: carteira.id,
    });
  }

  return { carteiras };
}

export default function (dados) {
  const carteira = dados.carteiras[__VU - 1];

  if (!carteira) {
    throw new Error(`Carteira não encontrada para VU ${__VU}.`);
  }

  const identificador = `k6-${__VU}-${__ITER}-${uuid()}`;
  const indiceApi = (__VU - 1 + __ITER) % API_URLS.length;

  const payload = {
    providerId: 'k6-load-test',
    externalTransactionId: identificador,
    playerId: carteira.playerId,
    walletId: carteira.walletId,
    roundId: `round-${__VU}`,
    gameId: 'jungle-k6-benchmark',
    kind: 'BET',
    money: {
      amount: '1.00',
      currency: 'BRL',
    },
  };

  const inicio = Date.now();

  const resposta = http.post(
    `${apiUrl(indiceApi)}/wagering/transactions`,
    JSON.stringify(payload),
    {
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': `idem-${identificador}`,
        'X-Correlation-Id': `correlation-${identificador}`,
      },
      tags: {
        etapa: 'aposta',
        api: `api-${indiceApi + 1}`,
      },
    },
  );

  const corpo = (() => {
    try {
      return JSON.parse(resposta.body);
    } catch {
      return {};
    }
  })();

  const sucesso = check(resposta, {
    'aposta respondida com HTTP 201': (r) => r.status === 201,
    'aposta processada': () => corpo.status === 'PROCESSED',
    'resposta possui identificador': () => Boolean(corpo.transactionId),
  });

  duracaoAposta.add(resposta.timings.duration);
  falhasAposta.add(!sucesso);
  apostasEnviadas.add(1);
}