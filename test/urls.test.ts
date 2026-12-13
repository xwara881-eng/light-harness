// Юнит-тесты URL-хелперов (багфиксы подключения: нормализация base URL,
// эндпоинты, проверка «тот же сервер» для сброса ключа при смене URL).

import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeBaseUrl,
  chatCompletionsUrl,
  responsesUrl,
  modelsUrl,
  sameServerOrigin,
} from "../src/llm/urls.ts";

test("normalizeBaseUrl: снимает завершающие слэши и пробелы по краям (баг 5)", () => {
  assert.equal(normalizeBaseUrl("http://127.0.0.1:1234/v1"), "http://127.0.0.1:1234/v1");
  assert.equal(normalizeBaseUrl("http://127.0.0.1:1234/v1/"), "http://127.0.0.1:1234/v1");
  assert.equal(normalizeBaseUrl("http://127.0.0.1:1234/v1///"), "http://127.0.0.1:1234/v1");
  assert.equal(normalizeBaseUrl("  http://127.0.0.1:1234  "), "http://127.0.0.1:1234");
});

test("chatCompletionsUrl: дописывает /v1 и эндпоинт; не дублирует их (баг 5)", () => {
  assert.equal(chatCompletionsUrl("http://127.0.0.1:1234"), "http://127.0.0.1:1234/v1/chat/completions");
  assert.equal(chatCompletionsUrl("http://127.0.0.1:1234/v1"), "http://127.0.0.1:1234/v1/chat/completions");
  assert.equal(chatCompletionsUrl("http://127.0.0.1:1234/v1/"), "http://127.0.0.1:1234/v1/chat/completions");
  // Пользователь вставил полный адрес эндпоинта — хвост не дублируется.
  assert.equal(chatCompletionsUrl("http://host/v1/chat/completions"), "http://host/v1/chat/completions");
  assert.equal(chatCompletionsUrl("http://host/chat/completions"), "http://host/chat/completions");
});

test("responsesUrl: дописывает /v1/responses; не дублирует (спецификация Responses API, пункт 2)", () => {
  assert.equal(responsesUrl("http://127.0.0.1:1234"), "http://127.0.0.1:1234/v1/responses");
  assert.equal(responsesUrl("http://127.0.0.1:1234/v1"), "http://127.0.0.1:1234/v1/responses");
  assert.equal(responsesUrl("http://127.0.0.1:1234/v1/"), "http://127.0.0.1:1234/v1/responses");
  // Пользователь вставил полный адрес эндпоинта — хвост не дублируется.
  assert.equal(responsesUrl("http://host/v1/responses"), "http://host/v1/responses");
  assert.equal(responsesUrl("http://host/responses"), "http://host/responses");
});

test("modelsUrl: дописывает /v1/models; не дублирует (баг 5)", () => {
  assert.equal(modelsUrl("http://127.0.0.1:1234"), "http://127.0.0.1:1234/v1/models");
  assert.equal(modelsUrl("http://127.0.0.1:1234/v1"), "http://127.0.0.1:1234/v1/models");
  assert.equal(modelsUrl("http://host/v1/models"), "http://host/v1/models");
});

test("sameServerOrigin: тот же origin — true; другой сервер — false (баг 3)", () => {
  // Тот же хост+порт, другой путь — тот же сервер.
  assert.equal(sameServerOrigin("http://127.0.0.1:1234/v1", "http://127.0.0.1:1234/other"), true);
  // Другой порт — другой сервер.
  assert.equal(sameServerOrigin("http://127.0.0.1:1234/v1", "http://127.0.0.1:1235/v1"), false);
  // Другая схема — другой сервер.
  assert.equal(sameServerOrigin("http://127.0.0.1:1234/v1", "https://127.0.0.1:1234/v1"), false);
  // Другой хост — другой сервер.
  assert.equal(sameServerOrigin("http://a.example/v1", "http://b.example/v1"), false);
  // Неразбираемый URL — считаем другим сервером (безопасно: ключ сбрасывается).
  assert.equal(sameServerOrigin("not a url", "http://127.0.0.1:1234/v1"), false);
  assert.equal(sameServerOrigin("", "http://127.0.0.1:1234/v1"), false);
});