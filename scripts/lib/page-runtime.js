/* Trae Token Meter 页面内运行时（由 scripts/lib/trae-hook.mjs 注入 Trae 渲染包）。

   1. 接收渲染进程流事件（metadata / token_usage / timing_events / context_usage ...）
   2. 维护当前窗口当前会话的指标：输出速度、TTFT、上下文使用率、历史记录
   3. 在当前窗口页面内用 Shadow DOM 渲染悬浮胶囊 + 详情面板（不占端口、不依赖扩展宿主）

   每个 Trae 窗口是独立渲染进程，各自持有自己的状态与 DOM，天然按窗口隔离。
   所有逻辑包裹在 try/catch 中，异常不影响 Trae 本身。 */
(function () {
  'use strict';

  var HOOK_NAME = '__TRAE_TOKEN_METER_HOOK__';
  try {
    if (globalThis[HOOK_NAME]) return;

    var MAX_HISTORY = 30;
    var MAX_RECENT_EVENTS = 60;
    // 新一轮生成尚未算出速度时，声浪条沿用上一轮的速度档位色，避免颜色先退回灰色
    var lastTierKey = '';
    var SECRET_KEY_RE = /^(ak|api[_-]?key|apikey|authorization|cookie|secret|password|token|query|content|text|reasoning_content|parsed_query)$/i;
    var MAX_DEPTH = 4;
    var MAX_ARRAY = 24;
    var MAX_STRING = 140;
    var TYPES = {
      metadata: 1,
      token_usage: 1,
      context_usage: 1,
      context_token_usage: 1,
      timing_events: 1,
      fee_usage: 1,
      done: 1,
      error: 1,
      queuing: 1
    };

    // ------------------------------------------------------------------
    // 事件字段裁剪（白名单 + 过滤敏感字段）
    // ------------------------------------------------------------------

    function isNum(v) {
      return typeof v === 'number' && Number.isFinite(v);
    }

    function clean(v, depth) {
      if (v == null) return v;
      var t = typeof v;
      if (t === 'number') return Number.isFinite(v) ? v : null;
      if (t === 'boolean') return v;
      if (t === 'string') return v.length > MAX_STRING ? v.slice(0, MAX_STRING) + '…' : v;
      if (t !== 'object' || depth >= MAX_DEPTH) return undefined;
      if (Array.isArray(v)) {
        var arr = [];
        for (var i = 0; i < v.length && i < MAX_ARRAY; i++) {
          var cv = clean(v[i], depth + 1);
          if (cv !== undefined) arr.push(cv);
        }
        return arr;
      }
      var out = {};
      var keys = Object.keys(v);
      for (var k = 0; k < keys.length; k++) {
        var key = keys[k];
        if (SECRET_KEY_RE.test(key)) continue;
        var val;
        try { val = v[key]; } catch (e) { continue; }
        var c = clean(val, depth + 1);
        if (c !== undefined) out[key] = c;
      }
      return out;
    }

    function shapeMetadata(t) {
      t = t || {};
      var u = t.user_message_context || t.userMessageContext || {};
      var mi = u.model_info || u.modelInfo || {};
      return {
        session_id: t.session_id || t.sessionId || null,
        message_id: t.message_id || null,
        turn_id: t.turn_id || null,
        message_index: t.message_index != null ? t.message_index : null,
        message_type: t.message_type || null,
        status: t.status || null,
        reply_to_message_id: t.reply_to_message_id || null,
        metadata_status: t.metadata_status || null,
        agent_type: t.agent_type || null,
        agent_id: t.agent_id || null,
        agent_name: t.agent_name || null,
        created_at: t.created_at || null,
        model: {
          provider: mi.provider || null,
          model_name: mi.model_name || null,
          display_model_name: mi.display_model_name || null,
          prompt_max_tokens: isNum(mi.prompt_max_tokens) ? mi.prompt_max_tokens : null,
          reasoning_effort_level: mi.reasoning_effort_level || null,
          multimodal: typeof mi.multimodal === 'boolean' ? mi.multimodal : null
        },
        mode: {
          plan: u.is_in_plan_mode != null ? u.is_in_plan_mode : null,
          spec: u.is_in_spec_mode != null ? u.is_in_spec_mode : null,
          code: u.is_in_code_mode != null ? u.is_in_code_mode : null,
          command_type: u.command_type || null
        }
      };
    }

    function shapeContextUsage(t) {
      t = t || {};
      var contexts = Array.isArray(t.contexts) ? t.contexts : [];
      var items = [];
      for (var i = 0; i < contexts.length && i < 60; i++) {
        var c = contexts[i] || {};
        items.push({
          context_type: c.context_type || null,
          display_type: c.display_type || null,
          status: c.status || null,
          original_char_count: isNum(c.original_char_count) ? c.original_char_count : null,
          actual_char_count: isNum(c.actual_char_count) ? c.actual_char_count : null,
          content_total_chars: isNum(c.content_total_chars) ? c.content_total_chars : null,
          content_included_chars: isNum(c.content_included_chars) ? c.content_included_chars : null
        });
      }
      var usage = [];
      var src = t.token_usage_by_display_type || t.tokenUsageByDisplayType;
      if (Array.isArray(src)) {
        for (var j = 0; j < src.length && j < 40; j++) {
          var x = src[j] || {};
          usage.push({
            display_type: x.display_type || null,
            estimate_included_tokens: isNum(x.estimate_included_tokens) ? x.estimate_included_tokens : null
          });
        }
      }
      return {
        contexts_count: contexts.length,
        contexts: items,
        token_usage_by_display_type: usage,
        updated_at: t.updated_at || null,
        context_batch_id: t.context_batch_id || null,
        chunk_index: isNum(t.chunk_index) ? t.chunk_index : null,
        chunk_total: isNum(t.chunk_total) ? t.chunk_total : null
      };
    }

    function shapeTiming(t) {
      t = t || {};
      return {
        model_name: t.model_name || null,
        model_provider_name: t.model_provider_name || null,
        is_server_retried: typeof t.is_server_retried === 'boolean' ? t.is_server_retried : null,
        server_timing_info: typeof t.server_timing_info === 'string'
          ? t.server_timing_info.slice(0, 8192)
          : (t.server_timing_info ? clean(t.server_timing_info, 0) : null),
        data: t.data ? clean(t.data, 0) : null
      };
    }

    function shapeFor(event, payload) {
      if (event === 'metadata') return shapeMetadata(payload);
      if (event === 'context_usage') return shapeContextUsage(payload);
      if (event === 'timing_events') return shapeTiming(payload);
      return clean(payload, 0);
    }

    // ------------------------------------------------------------------
    // 指标引擎（口径与已验证的真实事件一致）
    // ------------------------------------------------------------------

    function round1(value) {
      return Math.round(value * 10) / 10;
    }

    function toNum(value) {
      if (value === null || value === undefined || value === '') return null;
      var n = Number(value);
      return Number.isFinite(n) ? n : null;
    }

    function pickNum(obj, keys) {
      if (!obj || typeof obj !== 'object') return null;
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
        var n = toNum(obj[key]);
        if (n !== null) return n;
      }
      return null;
    }

    function createTurn() {
      return {
        messageId: null,
        turnId: null,
        model: null,
        status: 'idle',
        startedAt: null,
        doneAt: null,
        durationMs: null,
        statusMessage: null,
        callAt: null,
        calls: 0,
        inputTokens: null,
        outputTokens: null,
        completionTokens: null,
        reasoningTokens: null,
        cacheReadTokens: null,
        cacheCreationTokens: null,
        totalTokens: null,
        lastTurnTotalTokens: null,
        maxTokens: null,
        ttftMs: null,
        serverMs: null,
        gatewayMs: null,
        firstSseMs: null,
        decodeMs: null,
        clientTtftMs: null,
        tokPerSec: null,
        overallTokPerSec: null,
        credits: null,
        feeUsage: null,
        tokenUsageSeen: false,
        pendingFirstTokenAt: null,
        pendingTiming: null,
        lastTimingKey: null,
        lastTimingAt: 0
      };
    }

    function createState() {
      return {
        sessionId: null,
        model: null,
        turn: createTurn(),
        context: {
          usedTokens: null,
          maxTokens: null,
          fallbackMaxTokens: null,
          percent: null,
          source: null,
          breakdown: [],
          meta: null
        },
        totals: {
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          reasoningTokens: 0,
          credits: null
        },
        history: [],
        recentEvents: [],
        eventsReceived: 0,
        lastEventAt: 0,
        updatedAt: null
      };
    }

    var state = createState();

    function normalizeTokenUsage(raw) {
      if (!raw || typeof raw !== 'object') return {};
      var legacyInput = pickNum(raw, ['input']);
      var legacyOutput = pickNum(raw, ['output']);
      return {
        // Trae 的 input/output 是计费金额字符串（如 "0.000"），token 数取 prompt/completion_tokens
        input: pickNum(raw, ['prompt_tokens', 'promptTokens', 'input_tokens', 'inputTokens'])
          ?? (legacyInput !== null && legacyInput > 0 ? legacyInput : null),
        output: pickNum(raw, ['completion_tokens', 'completionTokens', 'output_tokens', 'outputTokens'])
          ?? (legacyOutput !== null && legacyOutput > 0 ? legacyOutput : null),
        reasoning: pickNum(raw, ['reasoning_tokens', 'reasoningTokens']),
        lastTurn: pickNum(raw, ['last_turn_total_tokens', 'lastTurnTotalTokens']),
        maxTokens: pickNum(raw, ['max_tokens', 'maxTokens']),
        totalTokens: pickNum(raw, ['total_tokens', 'totalTokens']),
        cacheRead: pickNum(raw, ['cache_read_input_tokens', 'cacheReadInputTokens', 'cache_read_tokens', 'cacheReadTokens', 'cache_read_token']),
        cacheCreation: pickNum(raw, ['cache_creation_input_tokens', 'cacheCreationInputTokens'])
      };
    }

    function flattenNumbers(value, out, depth) {
      out = out || {};
      depth = depth || 0;
      if (!value || typeof value !== 'object' || depth > 5) return out;
      var entries = Object.entries(value);
      for (var i = 0; i < entries.length; i++) {
        var key = entries[i][0];
        var item = entries[i][1];
        if (typeof item === 'number' && Number.isFinite(item)) {
          out[key] = item;
        } else if (typeof item === 'string' && /^-?\d+(\.\d+)?$/.test(item)) {
          out[key] = Number(item);
        } else if (item && typeof item === 'object') {
          flattenNumbers(item, out, depth + 1);
        }
      }
      return out;
    }

    function pickByRegex(flat, regex) {
      var entries = Object.entries(flat);
      for (var i = 0; i < entries.length; i++) {
        if (regex.test(entries[i][0]) && Number.isFinite(entries[i][1])) return entries[i][1];
      }
      return null;
    }

    function parseTimingPayload(payload) {
      var rawInfo = payload && payload.server_timing_info;
      var info = rawInfo;
      if (typeof rawInfo === 'string') {
        try { info = JSON.parse(rawInfo); } catch (e) { info = null; }
      }
      var flat = flattenNumbers(info || {});
      var dataFlat = flattenNumbers(payload && payload.data ? payload.data : {});
      var firstSseMs = flat.svr_10_first_sse_event_timing ?? flat.first_sse_event_timing ?? flat.first_sse_event_time ?? null;
      var ttftMs = flat.svr_06_platform_first_token_timing ?? flat.platform_first_token_timing
        ?? pickByRegex(flat, /(platform_first_token_timing|first_token_timing)$/i);
      var serverMs = flat.svr_11_server_processing_time ?? flat.server_processing_time
        ?? pickByRegex(flat, /(^|_)server_processing_time$/i);
      var gatewayMs = flat.svr_11_gateway_server_processing_time ?? flat.gateway_server_processing_time ?? null;

      var clientTtftMs = null;
      var rs17 = dataFlat.rs_17_before_request_llm;
      var rs18 = dataFlat.rs_18_llm_response_first_token;
      if (Number.isFinite(rs17) && Number.isFinite(rs18) && rs18 > rs17 && rs18 - rs17 < 60 * 60 * 1000) {
        clientTtftMs = Math.round(rs18 - rs17);
      }
      return {
        ttftMs: ttftMs !== null && ttftMs >= 0 ? ttftMs : null,
        serverMs: serverMs !== null && serverMs > 0 ? serverMs : null,
        gatewayMs: gatewayMs !== null && gatewayMs > 0 ? gatewayMs : null,
        firstSseMs: firstSseMs !== null && firstSseMs > 0 ? firstSseMs : null,
        clientTtftMs: clientTtftMs
      };
    }

    function recalcContextPercent() {
      var ctx = state.context;
      if (ctx.usedTokens === null || ctx.maxTokens === null || ctx.maxTokens <= 0) {
        ctx.percent = null;
        return;
      }
      ctx.percent = Math.round((ctx.usedTokens / ctx.maxTokens) * 10000) / 100;
    }

    function resetSession(sessionId) {
      var eventsReceived = state.eventsReceived;
      var lastEventAt = state.lastEventAt;
      state = createState();
      state.sessionId = sessionId || null;
      state.updatedAt = Date.now();
      state.eventsReceived = eventsReceived;
      state.lastEventAt = lastEventAt;
    }

    function onMetadata(msg, payload) {
      var p = payload || {};
      var model = p.model || {};
      var modelName = model.display_model_name || model.model_name || null;
      var messageId = p.message_id || p.messageId || null;
      var turnChanged = messageId && state.turn.messageId && messageId !== state.turn.messageId;
      if (turnChanged) {
        var keepModel = state.model;
        var keepMax = state.context.maxTokens;
        var keepFallback = state.context.fallbackMaxTokens;
        var keepBreakdown = state.context.breakdown;
        var keepMeta = state.context.meta;
        state.turn = createTurn();
        state.turn.model = keepModel;
        state.context.maxTokens = keepMax;
        state.context.fallbackMaxTokens = keepFallback;
        state.context.breakdown = keepBreakdown;
        state.context.meta = keepMeta;
      }
      var turn = state.turn;
      if (modelName) {
        state.model = modelName;
        turn.model = modelName;
      }
      if (model.prompt_max_tokens != null) {
        var fallback = toNum(model.prompt_max_tokens);
        state.context.fallbackMaxTokens = fallback;
        if (!turn.tokenUsageSeen) {
          state.context.maxTokens = fallback;
          recalcContextPercent();
        }
      }
      if (messageId) turn.messageId = messageId;
      if (p.turn_id) turn.turnId = p.turn_id;
      if (!turn.startedAt) turn.startedAt = msg.at || Date.now();
      turn.status = p.status || (turn.status === 'idle' ? 'in_progress' : turn.status);
    }

    function onTokenUsage(msg, payload) {
      var turn = state.turn;
      var at = toNum(msg.at) || Date.now();
      if (!turn.startedAt) turn.startedAt = at;
      turn.callAt = at;
      turn.calls += 1;
      turn.tokenUsageSeen = true;
      turn.status = ['idle', 'queuing'].indexOf(turn.status) >= 0 ? 'in_progress' : turn.status;

      var u = normalizeTokenUsage(payload);
      if (u.input !== null) turn.inputTokens = u.input;
      var reasoning = u.reasoning !== null ? u.reasoning : 0;
      if (u.output !== null) {
        turn.completionTokens = u.output;
        turn.outputTokens = u.output + reasoning;
      }
      if (u.reasoning !== null) turn.reasoningTokens = u.reasoning;
      if (u.cacheRead !== null) turn.cacheReadTokens = u.cacheRead;
      if (u.cacheCreation !== null) turn.cacheCreationTokens = u.cacheCreation;
      if (u.totalTokens !== null) turn.totalTokens = u.totalTokens;

      if (u.lastTurn !== null) {
        state.context.usedTokens = u.lastTurn;
        state.context.source = 'token_usage.last_turn_total_tokens';
        turn.lastTurnTotalTokens = u.lastTurn;
      }
      if (u.maxTokens !== null) {
        state.context.maxTokens = u.maxTokens;
        turn.maxTokens = u.maxTokens;
      }
      recalcContextPercent();

      // 同一调用内可能先后收到两条 timing_events（第二条补全 data），合并后只在调用完成时应用
      var pt = turn.pendingTiming;
      if (pt) {
        turn.ttftMs = pt.ttftMs;
        turn.serverMs = pt.serverMs;
        turn.gatewayMs = pt.gatewayMs;
        turn.firstSseMs = pt.firstSseMs;
        turn.clientTtftMs = pt.clientTtftMs;
      }

      // 生成耗时 = token_usage 到达时间 - 首 token（timing_events）到达时间
      var output = turn.outputTokens;
      turn.decodeMs = null;
      turn.tokPerSec = null;
      turn.overallTokPerSec = null;
      if (turn.pendingFirstTokenAt) {
        var decodeMs = at - turn.pendingFirstTokenAt;
        if (decodeMs > 0) {
          turn.decodeMs = decodeMs;
          if (output !== null && output > 0) {
            turn.tokPerSec = round1(output / (decodeMs / 1000));
            if (turn.ttftMs !== null && turn.ttftMs >= 0) {
              var totalSec = (turn.ttftMs + decodeMs) / 1000;
              if (totalSec > 0) turn.overallTokPerSec = round1(output / totalSec);
            }
          }
        }
      }
      turn.pendingFirstTokenAt = null;
      turn.pendingTiming = null;
      turn.lastTimingKey = null;

      state.totals.calls += 1;
      state.totals.inputTokens += turn.inputTokens || 0;
      state.totals.outputTokens += output || 0;
      state.totals.cacheReadTokens += turn.cacheReadTokens || 0;
      state.totals.reasoningTokens += turn.reasoningTokens || 0;

      state.history.push({
        at: at,
        messageId: turn.messageId,
        model: turn.model || state.model || null,
        status: turn.status,
        inputTokens: turn.inputTokens,
        outputTokens: output,
        reasoningTokens: turn.reasoningTokens,
        cacheReadTokens: turn.cacheReadTokens,
        cacheCreationTokens: turn.cacheCreationTokens,
        ttftMs: turn.ttftMs,
        clientTtftMs: turn.clientTtftMs,
        decodeMs: turn.decodeMs,
        tokPerSec: turn.tokPerSec,
        overallTokPerSec: turn.overallTokPerSec,
        durationMs: turn.decodeMs,
        credits: turn.credits,
        contextUsed: state.context.usedTokens,
        contextMax: state.context.maxTokens,
        contextPercent: state.context.percent
      });
      if (state.history.length > MAX_HISTORY) state.history.splice(0, state.history.length - MAX_HISTORY);
    }

    function onTimingEvents(msg, payload) {
      var turn = state.turn;
      var at = toNum(msg.at) || Date.now();
      if (!turn.startedAt) turn.startedAt = at;

      var parsed = parseTimingPayload(payload);
      var key = [parsed.ttftMs, parsed.serverMs, parsed.gatewayMs, parsed.firstSseMs].join('|');
      var duplicate = key === turn.lastTimingKey && (at - turn.lastTimingAt) < 3000;
      if (!duplicate) {
        turn.pendingFirstTokenAt = at;
        turn.lastTimingKey = key;
        turn.pendingTiming = Object.assign({}, parsed);
      } else if (turn.pendingTiming) {
        if (turn.pendingTiming.clientTtftMs === null && parsed.clientTtftMs !== null) {
          turn.pendingTiming.clientTtftMs = parsed.clientTtftMs;
        }
        if (turn.pendingTiming.firstSseMs === null && parsed.firstSseMs !== null) {
          turn.pendingTiming.firstSseMs = parsed.firstSseMs;
        }
      }
      turn.lastTimingAt = at;
    }

    function onContextUsage(msg, payload) {
      var p = payload || {};
      var usage = Array.isArray(p.token_usage_by_display_type) ? p.token_usage_by_display_type : [];
      state.context.breakdown = usage
        .map(function (item) {
          return {
            displayType: item && item.display_type ? item.display_type : null,
            tokens: toNum(item && item.estimate_included_tokens)
          };
        })
        .filter(function (item) { return item.displayType || item.tokens !== null; });
      state.context.meta = {
        contextsCount: toNum(p.contexts_count),
        chunkIndex: toNum(p.chunk_index),
        chunkTotal: toNum(p.chunk_total),
        updatedAt: p.updated_at || null
      };
    }

    function onFeeUsage(msg, payload) {
      var turn = state.turn;
      turn.feeUsage = payload || null;
      var credits = pickNum(payload, ['credits', 'credits_float', 'creditsFloat', 'cost', 'total_credits', 'fee', 'amount']);
      if (credits !== null) turn.credits = credits;
    }

    function onDone(msg, payload) {
      var turn = state.turn;
      var at = toNum(msg.at) || Date.now();
      var p = payload || {};
      var status = 'completed';
      if (p.status && typeof p.status === 'string') status = p.status;
      else if (p.payloadStatus && typeof p.payloadStatus === 'string') status = p.payloadStatus;
      else if (p.error || p.code) status = 'error';
      if (!turn.doneAt) {
        turn.doneAt = at;
        if (turn.startedAt && at >= turn.startedAt) turn.durationMs = at - turn.startedAt;
      }
      turn.status = status;
      turn.pendingFirstTokenAt = null;
      turn.pendingTiming = null;
      turn.lastTimingKey = null;
    }

    function onError(msg, payload) {
      var turn = state.turn;
      var at = toNum(msg.at) || Date.now();
      var p = payload || {};
      var message = p.message || p.error || p.msg || p.code || 'error';
      turn.status = 'error';
      if (!turn.statusMessage) turn.statusMessage = String(message).slice(0, 200);
      if (!turn.doneAt) {
        turn.doneAt = at;
        if (turn.startedAt && at >= turn.startedAt) turn.durationMs = at - turn.startedAt;
      }
      turn.pendingFirstTokenAt = null;
      turn.pendingTiming = null;
      turn.lastTimingKey = null;
    }

    function handleMessage(msg) {
      if (!msg || typeof msg !== 'object') return false;
      var event = typeof msg.event === 'string' ? msg.event : '';
      if (!event || !TYPES[event]) return false;
      var payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
      var at = toNum(msg.at) || Date.now();
      msg.at = at;

      state.eventsReceived += 1;
      state.lastEventAt = at;

      var sid = msg.sessionId || payload.session_id || payload.sessionId || null;
      if (sid && sid !== state.sessionId) {
        resetSession(String(sid));
      } else if (!state.updatedAt) {
        state.updatedAt = at;
      }

      state.recentEvents.push({
        at: at,
        event: event,
        sessionId: sid ? String(sid) : null,
        payload: payload
      });
      if (state.recentEvents.length > MAX_RECENT_EVENTS) {
        state.recentEvents.splice(0, state.recentEvents.length - MAX_RECENT_EVENTS);
      }

      switch (event) {
        case 'metadata': onMetadata(msg, payload); break;
        case 'token_usage': onTokenUsage(msg, payload); break;
        case 'timing_events': onTimingEvents(msg, payload); break;
        case 'context_usage': onContextUsage(msg, payload); break;
        case 'context_token_usage': break;
        case 'fee_usage': onFeeUsage(msg, payload); break;
        case 'done': onDone(msg, payload); break;
        case 'error': onError(msg, payload); break;
        case 'queuing':
          if (!state.turn.startedAt) state.turn.startedAt = at;
          if (state.turn.status === 'idle') state.turn.status = 'queuing';
          break;
        default: return false;
      }

      state.updatedAt = Date.now();
      return true;
    }

    function getPublicState() {
      var turn = state.turn;
      var speeds = state.history
        .map(function (item) { return item.tokPerSec ?? item.overallTokPerSec; })
        .filter(function (v) { return Number.isFinite(v) && v > 0; });
      var avgSpeed = speeds.length ? round1(speeds.reduce(function (a, b) { return a + b; }, 0) / speeds.length) : null;
      var peakSpeed = speeds.length ? round1(Math.max.apply(Math, speeds)) : null;
      return {
        eventsReceived: state.eventsReceived,
        lastEventAt: state.lastEventAt,
        sessionId: state.sessionId,
        model: state.model,
        updatedAt: state.updatedAt,
        context: {
          usedTokens: state.context.usedTokens,
          maxTokens: state.context.maxTokens,
          fallbackMaxTokens: state.context.fallbackMaxTokens,
          percent: state.context.percent,
          source: state.context.source,
          breakdown: state.context.breakdown,
          meta: state.context.meta
        },
        turn: {
          messageId: turn.messageId,
          model: turn.model,
          status: turn.status,
          startedAt: turn.startedAt,
          doneAt: turn.doneAt,
          durationMs: turn.durationMs,
          statusMessage: turn.statusMessage,
          callAt: turn.callAt,
          calls: turn.calls,
          inputTokens: turn.inputTokens,
          outputTokens: turn.outputTokens,
          completionTokens: turn.completionTokens,
          reasoningTokens: turn.reasoningTokens,
          cacheReadTokens: turn.cacheReadTokens,
          cacheCreationTokens: turn.cacheCreationTokens,
          totalTokens: turn.totalTokens,
          ttftMs: turn.ttftMs,
          clientTtftMs: turn.clientTtftMs,
          serverMs: turn.serverMs,
          gatewayMs: turn.gatewayMs,
          firstSseMs: turn.firstSseMs,
          decodeMs: turn.decodeMs,
          tokPerSec: turn.tokPerSec,
          overallTokPerSec: turn.overallTokPerSec,
          credits: turn.credits
        },
        totals: Object.assign({}, state.totals),
        avgSpeed: avgSpeed,
        peakSpeed: peakSpeed,
        history: state.history.slice(-20)
      };
    }

    // ------------------------------------------------------------------
    // 页面内悬浮 UI（Shadow DOM，天然随窗口隔离）
    // ------------------------------------------------------------------

    var PANEL_CSS = [
      ':host { all: initial; }',
      '* { box-sizing: border-box; }',
      '.tm-wrap {',
      '  display: flex; flex-direction: column; align-items: flex-end; gap: 8px;',
      '  pointer-events: none;',
      '  font-family: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;',
      '  font-size: 12px; line-height: 1.45;',
      '  color: #eef2f7;',
      '}',
      '.tm-pill {',
      '  pointer-events: auto; display: inline-flex; align-items: center; gap: 8px;',
      '  padding: 5px 10px; border-radius: 8px;',
      '  border: 1px solid rgba(255,255,255,.12);',
      '  background: rgba(15,17,21,.92);',
      '  color: #eef2f7; font-family: "Cascadia Mono", "JetBrains Mono", Consolas, "Courier New", monospace;',
      '  font-size: 11.5px; font-variant-numeric: tabular-nums; cursor: grab;',
      '  touch-action: none; user-select: none; -webkit-user-select: none;',
      '  box-shadow: 0 6px 18px rgba(0,0,0,.35), inset 0 1px 0 rgba(255,255,255,.06);',
      '  -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px);',
      '  transition: border-color .15s ease, background .15s ease, transform .12s ease;',
      '}',
      '.tm-pill:hover { border-color: rgba(255,255,255,.24); background: rgba(22,25,31,.96); }',
      '.tm-pill:active { transform: translateY(1px); }',
      '.tm-pill.tm-dragging, .tm-pill.tm-dragging:active { cursor: grabbing; transform: none; }',
      '.tm-pill:focus-visible { outline: 1px solid #6ea8fe; outline-offset: 2px; }',
      '.tm-dot { width: 7px; height: 7px; border-radius: 50%; background: #3ddc97; box-shadow: 0 0 0 3px rgba(61,220,151,.16), 0 0 8px rgba(61,220,151,.45); flex: none; }',
      // 胶囊左侧：声浪条（生成中随速度档位跳动；空闲灰 / 错误红）
      '.tm-eq { display: inline-flex; align-items: flex-end; gap: 2px; height: 12px; flex: none; }',
      '.tm-eq i { width: 2.5px; border-radius: 1px; background: currentColor; transform: scaleY(.4); transform-origin: bottom; }',
      '.tm-eq i:nth-child(1) { height: 5px; }',
      '.tm-eq i:nth-child(2) { height: 11px; }',
      '.tm-eq i:nth-child(3) { height: 8px; }',
      '.tm-eq i:nth-child(4) { height: 12px; }',
      '.tm-eq.idle { color: #667085; }',
      '.tm-eq.error { color: #ff6b6b; }',
      '.tm-eq.busy i { animation: tm-eq 1s ease-in-out infinite; }',
      '.tm-eq.busy i:nth-child(2) { animation-delay: .15s; }',
      '.tm-eq.busy i:nth-child(3) { animation-delay: .3s; }',
      '.tm-eq.busy i:nth-child(4) { animation-delay: .45s; }',
      '.tm-eq.busy.fast { color: #3ddc97; animation-duration: .55s; }',
      '.tm-eq.busy.medium { color: #f6c453; animation-duration: .8s; }',
      '.tm-eq.busy.slow { color: #ff6b6b; animation-duration: 1.25s; }',
      '@keyframes tm-eq { 0%,100% { transform: scaleY(.4); } 50% { transform: scaleY(1); } }',
      // 胶囊右侧：上下文圆环 + 百分比（圆环颜色随使用率分档）
      '.tm-ctx { display: inline-flex; align-items: center; gap: 6px; flex: none; }',
      '.tm-ring { --p: 0; width: 14px; height: 14px; border-radius: 50%; position: relative; flex: none;',
      '  background: conic-gradient(currentColor calc(var(--p) * 1%), rgba(255,255,255,.16) 0); }',
      '.tm-ring::after { content: ""; position: absolute; inset: 3px; border-radius: 50%; background: rgba(15,17,21,.92); }',
      '.tm-ring.safe { color: #3ddc97; }',
      '.tm-ring.warn { color: #f6c453; }',
      '.tm-ring.danger { color: #ff6b6b; }',
      '.tm-ring.empty { color: #667085; }',
      '.tm-pct { color: #eef2f7; font-weight: 600; }',
      '.tm-dot.fast { background: #3ddc97; color: #3ddc97; box-shadow: 0 0 0 3px rgba(61,220,151,.16), 0 0 8px rgba(61,220,151,.45); }',
      '.tm-dot.medium { background: #f6c453; color: #f6c453; box-shadow: 0 0 0 3px rgba(246,196,83,.16), 0 0 8px rgba(246,196,83,.4); }',
      '.tm-dot.slow { background: #ff6b6b; color: #ff6b6b; box-shadow: 0 0 0 3px rgba(255,107,107,.16), 0 0 8px rgba(255,107,107,.4); }',
      '.tm-dot.idle { background: #667085; color: #667085; box-shadow: none; }',
      '.tm-dot.error { background: #ff6b6b; color: #ff6b6b; box-shadow: 0 0 0 3px rgba(255,107,107,.16), 0 0 8px rgba(255,107,107,.4); }',
      // 生成中：状态点变为旋转光圈（currentColor 跟随速度分层色）
      '.tm-dot.busy, .tm-pill .tm-dot.busy {',
      '  width: 11px; height: 11px; background: transparent; border-radius: 50%;',
      '  border: 2px solid currentColor; border-top-color: transparent;',
      '  box-shadow: none; animation: tm-spin .7s linear infinite;',
      '}',
      '@keyframes tm-spin { to { transform: rotate(360deg); } }',
      '.tm-panel {',
      '  pointer-events: auto; display: none; width: 364px; max-width: calc(100vw - 32px);',
      '  max-height: min(640px, calc(100vh - 110px)); overflow: auto;',
      '  padding: 14px 12px 12px 16px; border-radius: 12px;',
      '  scrollbar-width: thin; scrollbar-color: rgba(255,255,255,.22) transparent; scrollbar-gutter: stable;',
      '  border: 1px solid rgba(255,255,255,.10);',
      '  background: linear-gradient(180deg, rgba(20,23,29,.97), rgba(13,15,19,.97));',
      '  color: #eef2f7; box-shadow: 0 18px 48px rgba(0,0,0,.5), inset 0 1px 0 rgba(255,255,255,.06);',
      '  -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px);',
      '}',
      '.tm-panel::-webkit-scrollbar, .tm-history::-webkit-scrollbar { width: 6px; height: 6px; }',
      '.tm-panel::-webkit-scrollbar-track, .tm-history::-webkit-scrollbar-track { background: transparent; }',
      '.tm-panel::-webkit-scrollbar-thumb, .tm-history::-webkit-scrollbar-thumb { background: rgba(255,255,255,.16); border-radius: 999px; }',
      '.tm-panel:hover::-webkit-scrollbar-thumb, .tm-history:hover::-webkit-scrollbar-thumb { background: rgba(255,255,255,.32); }',
      '.tm-panel::-webkit-scrollbar-corner, .tm-history::-webkit-scrollbar-corner { background: transparent; }',
      '.tm-wrap.open .tm-panel { display: block; }',
      '.tm-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }',
      '.tm-title { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 700; letter-spacing: .3px; }',
      '.tm-logo { width: 16px; height: 16px; border-radius: 5px; background: linear-gradient(135deg, #3ddc97, #6ea8fe); position: relative; flex: none; box-shadow: 0 0 12px rgba(61,220,151,.25); }',
      ".tm-logo::after { content: ''; position: absolute; inset: 4px; background: #0f1115; clip-path: polygon(50% 0, 100% 100%, 0 100%); }",
      '.tm-head-right { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }',
      '.tm-model { color: #8a94a6; font-size: 11px; max-width: 185px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.tm-close {',
      '  border: 0; background: transparent; color: #8a94a6; cursor: pointer;',
      '  width: 20px; height: 20px; border-radius: 5px; font-size: 15px; line-height: 1; padding: 0;',
      '}',
      '.tm-close:hover { background: rgba(255,255,255,.08); color: #eef2f7; }',
      '.tm-hero { display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; }',
      '.tm-label { display: flex; align-items: center; gap: 5px; color: #8a94a6; font-size: 10.5px; letter-spacing: .5px; margin-bottom: 5px; }',
      '.tm-big { font-family: "Cascadia Mono", "JetBrains Mono", Consolas, "Courier New", monospace; font-size: 34px; font-weight: 700; letter-spacing: -1px; line-height: 1; color: #f6f8fb; font-variant-numeric: tabular-nums; }',
      '.tm-unit { font-size: 11px; font-weight: 500; color: #8a94a6; margin-left: 5px; }',
      '.tm-tier { display: inline-block; margin-left: 7px; padding: 1px 6px; border-radius: 4px; font-family: "Cascadia Mono", "JetBrains Mono", Consolas, monospace; font-size: 9px; letter-spacing: 1px; vertical-align: 2px; border: 1px solid currentColor; color: #8a94a6; }',
      '.tm-tier.fast { color: #3ddc97; background: rgba(61,220,151,.08); }',
      '.tm-tier.medium { color: #f6c453; background: rgba(246,196,83,.08); }',
      '.tm-tier.slow { color: #ff6b6b; background: rgba(255,107,107,.08); }',
      '.tm-speed-sub { color: #8a94a6; font-size: 11px; text-align: right; max-width: 160px; font-variant-numeric: tabular-nums; }',
      '.tm-chips { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 10px; }',
      '.tm-chip {',
      '  padding: 3px 7px; border-radius: 5px; font-size: 10.5px;',
      '  background: rgba(255,255,255,.05); border: 1px solid rgba(255,255,255,.06);',
      '  color: #aab3c2; font-variant-numeric: tabular-nums;',
      '}',
      '.tm-chip b { font-family: "Cascadia Mono", "JetBrains Mono", Consolas, monospace; font-weight: 600; color: #eef2f7; margin-left: 3px; }',
      '.tm-section { margin-top: 12px; padding-top: 11px; border-top: 1px solid rgba(255,255,255,.07); }',
      '.tm-ctx-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }',
      '.tm-ctx-pct { font-family: "Cascadia Mono", "JetBrains Mono", Consolas, monospace; font-size: 18px; font-weight: 700; font-variant-numeric: tabular-nums; color: #eef2f7; }',
      '.tm-bar { position: relative; height: 8px; border-radius: 3px; background: rgba(255,255,255,.08); overflow: hidden; margin: 7px 0 6px; }',
      '.tm-bar-fill { height: 100%; width: 0%; border-radius: 3px; background: #3ddc97; box-shadow: 0 0 10px rgba(61,220,151,.35); transition: width .25s ease; }',
      '.tm-bar-fill.warn { background: #f6c453; box-shadow: 0 0 10px rgba(246,196,83,.35); }',
      '.tm-bar-fill.danger { background: #ff6b6b; box-shadow: 0 0 10px rgba(255,107,107,.4); }',
      ".tm-bar::after { content: ''; position: absolute; inset: 0; pointer-events: none; background: repeating-linear-gradient(90deg, transparent 0 9px, rgba(13,15,19,.8) 9px 10px); }",
      '.tm-muted { color: #8a94a6; font-size: 11px; font-variant-numeric: tabular-nums; }',
      '.tm-rows { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 18px; margin-top: 6px; }',
      '.tm-kv { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; padding: 4px 0; border-bottom: 1px dashed rgba(255,255,255,.07); min-width: 0; }',
      '.tm-kv .k { color: #8a94a6; font-size: 10.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
      '.tm-kv .v { font-family: "Cascadia Mono", "JetBrains Mono", Consolas, monospace; font-weight: 600; font-size: 11.5px; font-variant-numeric: tabular-nums; white-space: nowrap; color: #eef2f7; }',
      '.tm-history { margin-top: 6px; max-height: 190px; overflow: auto; scrollbar-width: thin; scrollbar-color: rgba(255,255,255,.2) transparent; padding-right: 2px; }',
      '.tm-hrow {',
      '  display: grid; grid-template-columns: 48px minmax(0, 1fr) 40px 54px 44px 36px;',
      '  gap: 5px; align-items: center; padding: 5px; border-bottom: 1px solid rgba(255,255,255,.05);',
      '  font-family: "Cascadia Mono", "JetBrains Mono", Consolas, monospace; font-size: 10.5px;',
      '  font-variant-numeric: tabular-nums; color: #cfd6e2;',
      '}',
      '.tm-hrow:hover { background: rgba(255,255,255,.04); }',
      '.tm-hrow.tm-hhead { position: sticky; top: 0; z-index: 1; color: #8a94a6; font-size: 9.5px; letter-spacing: .4px; background: #12151b; border-bottom: 1px solid rgba(255,255,255,.1); padding: 4px 5px; }',
      '.tm-hrow .tm-model { max-width: none; color: #cfd6e2; font-family: inherit; }',
      '.tm-num { text-align: right; }',
      '.tm-empty { color: #8a94a6; font-size: 11px; padding: 8px 2px; }',
      '.tm-foot { margin-top: 11px; padding-top: 9px; border-top: 1px solid rgba(255,255,255,.07); display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 10.5px; color: #8a94a6; }',
      '.tm-foot-brand { letter-spacing: .5px; font-weight: 600; color: #aab3c2; }',
      '.tm-foot-link { color: #6ea8fe; text-decoration: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 210px; }',
      '.tm-foot-link:hover { color: #9bc2ff; text-decoration: underline; }'
    ].join('\n');

    // 注意：Trae workbench 启用了 Trusted Types（require-trusted-types-for 'script'），
    // 不能用 innerHTML 赋值，这里全部用 createElement / textContent 构建 DOM。
    function makeEl(tag, attrs, children) {
      var node = document.createElement(tag);
      if (attrs) {
        for (var k in attrs) {
          if (!Object.prototype.hasOwnProperty.call(attrs, k)) continue;
          var v = attrs[k];
          if (v === null || v === undefined) continue;
          if (k === 'class') node.className = v;
          else if (k === 'text') node.textContent = v;
          else if (k === 'id') node.id = v;
          else node.setAttribute(k, v);
        }
      }
      if (children) {
        for (var i = 0; i < children.length; i++) {
          var child = children[i];
          if (child === null || child === undefined) continue;
          node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
        }
      }
      return node;
    }

    function buildPanelDom(shadow) {
      while (shadow.firstChild) shadow.removeChild(shadow.firstChild);
      var styleEl = document.createElement('style');
      styleEl.textContent = PANEL_CSS;
      shadow.appendChild(styleEl);

      function kv(labelText, id) {
        return makeEl('div', { 'class': 'tm-kv' }, [
          makeEl('span', { 'class': 'k', text: labelText }),
          makeEl('span', { 'class': 'v', id: id, text: '—' })
        ]);
      }

      function chip(labelText, id) {
        return makeEl('span', { 'class': 'tm-chip' }, [
          labelText,
          ' ',
          makeEl('b', { id: id, text: '—' })
        ]);
      }

      var REPO_URL = 'https://github.com/sallaixu/TraeMeter.git';
      var repoLink = makeEl('a', {
        'class': 'tm-foot-link',
        href: REPO_URL,
        target: '_blank',
        rel: 'noopener noreferrer',
        title: REPO_URL,
        text: 'github.com/sallaixu/TraeMeter'
      });
      repoLink.addEventListener('click', function (e) {
        try {
          e.preventDefault();
          e.stopPropagation();
          if (typeof window !== 'undefined' && typeof window.open === 'function') {
            window.open(REPO_URL, '_blank', 'noopener,noreferrer');
          }
        } catch (err) { /* ignore */ }
      });

      var panel = makeEl('div', { 'class': 'tm-panel', id: 'tm-panel' }, [
        makeEl('div', { 'class': 'tm-head' }, [
          makeEl('div', { 'class': 'tm-title' }, [
            makeEl('span', { 'class': 'tm-logo' }),
            'TraeMeter'
          ]),
          makeEl('div', { 'class': 'tm-head-right' }, [
            makeEl('span', { 'class': 'tm-model', id: 'tm-model', text: '—' }),
            makeEl('button', { 'class': 'tm-close', id: 'tm-close', type: 'button', title: '收起', text: '×' })
          ])
        ]),
        makeEl('div', { 'class': 'tm-hero' }, [
          makeEl('div', {}, [
            makeEl('div', { 'class': 'tm-label' }, [
              makeEl('span', { 'class': 'tm-dot idle', id: 'tm-dot' }),
              '输出速度'
            ]),
            makeEl('div', { 'class': 'tm-big' }, [
              makeEl('span', { id: 'tm-speed', text: '—' }),
              makeEl('span', { 'class': 'tm-unit', text: 'tok/s' }),
              makeEl('span', { 'class': 'tm-tier', id: 'tm-tier', text: '—' })
            ])
          ]),
          makeEl('div', { 'class': 'tm-speed-sub', id: 'tm-speed-sub', text: '等待用量事件' })
        ]),
        makeEl('div', { 'class': 'tm-chips' }, [
          chip('TTFT', 'tm-ttft'),
          chip('生成', 'tm-decode'),
          chip('客户端首字', 'tm-client-ttft'),
          chip('整轮', 'tm-turn')
        ]),
        makeEl('div', { 'class': 'tm-section' }, [
          makeEl('div', { 'class': 'tm-ctx-head' }, [
            makeEl('span', { 'class': 'tm-label', text: '上下文用量' }),
            makeEl('span', { 'class': 'tm-ctx-pct', id: 'tm-ctx-pct', text: '—' })
          ]),
          makeEl('div', { 'class': 'tm-bar' }, [
            makeEl('div', { 'class': 'tm-bar-fill', id: 'tm-ctx-bar' })
          ]),
          makeEl('div', { 'class': 'tm-muted', id: 'tm-ctx-detail', text: '暂无用量' }),
          makeEl('div', { 'class': 'tm-chips', id: 'tm-ctx-chips' })
        ]),
        makeEl('div', { 'class': 'tm-section' }, [
          makeEl('div', { 'class': 'tm-label', text: '最近一次调用' }),
          makeEl('div', { 'class': 'tm-rows' }, [
            kv('输出 tokens', 'tm-out'),
            kv('输入 tokens', 'tm-in'),
            kv('缓存读取', 'tm-cache'),
            kv('推理 tokens', 'tm-reason'),
            kv('总 tokens', 'tm-total'),
            kv('整体速度（含 TTFT）', 'tm-overall'),
            kv('状态', 'tm-status'),
            kv('Credits', 'tm-credits')
          ])
        ]),
        makeEl('div', { 'class': 'tm-section' }, [
          makeEl('div', { 'class': 'tm-label', text: '本次会话统计' }),
          makeEl('div', { 'class': 'tm-rows' }, [
            kv('调用次数', 'tm-s-calls'),
            kv('累计输入', 'tm-s-in'),
            kv('累计输出', 'tm-s-out'),
            kv('累计缓存读取', 'tm-s-cache'),
            kv('平均速度', 'tm-s-avg'),
            kv('峰值速度', 'tm-s-peak')
          ])
        ]),
        makeEl('div', { 'class': 'tm-section' }, [
          makeEl('div', { 'class': 'tm-label', text: '历史记录（每次 LLM 调用）' }),
          makeEl('div', { 'class': 'tm-history', id: 'tm-history' }, [
            makeEl('div', { 'class': 'tm-hrow tm-hhead' }, [
              makeEl('span', { text: 'TIME' }),
              makeEl('span', { text: 'MODEL' }),
              makeEl('span', { 'class': 'tm-num', text: 'OUT' }),
              makeEl('span', { 'class': 'tm-num', text: 'TOK/S' }),
              makeEl('span', { 'class': 'tm-num', text: 'TTFT' }),
              makeEl('span', { 'class': 'tm-num', text: 'CTX' })
            ])
          ])
        ]),
        makeEl('div', { 'class': 'tm-foot' }, [
          makeEl('span', { 'class': 'tm-foot-brand', text: 'TraeMeter' }),
          repoLink
        ])
      ]);

      var pill = makeEl('button', {
        'class': 'tm-pill',
        id: 'tm-pill',
        type: 'button',
        title: '拖动移动位置 · 点击展开 / 收起 TraeMeter'
      }, [
        makeEl('span', { 'class': 'tm-eq idle', id: 'tm-pill-eq' }, [
          makeEl('i'), makeEl('i'), makeEl('i'), makeEl('i')
        ]),
        makeEl('span', { id: 'tm-pill-text', text: 'TraeMeter' }),
        makeEl('span', { 'class': 'tm-ctx', id: 'tm-pill-ctx' }, [
          makeEl('span', { 'class': 'tm-ring empty', id: 'tm-pill-ring' }),
          makeEl('span', { 'class': 'tm-pct', id: 'tm-pill-pct' })
        ])
      ]);

      var wrap = makeEl('div', { 'class': 'tm-wrap', id: 'tm-wrap' }, [panel, pill]);
      shadow.appendChild(wrap);
    }

    function fmtNum(value) {
      var n = Number(value);
      if (value === null || value === undefined || value === '' || !Number.isFinite(n)) return '—';
      return n.toLocaleString('en-US', { maximumFractionDigits: 1 });
    }

    function fmtCompact(value) {
      var n = Number(value);
      if (value === null || value === undefined || value === '' || !Number.isFinite(n)) return '—';
      if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(2) + 'M';
      if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(1) + 'k';
      return fmtNum(n);
    }

    function fmtK(value) {
      var n = Number(value);
      if (value === null || value === undefined || value === '' || !Number.isFinite(n)) return '—';
      if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(1) + 'k';
      return fmtNum(n);
    }

    function fmtMs(value) {
      var n = Number(value);
      if (value === null || value === undefined || value === '' || !Number.isFinite(n) || n < 0) return '—';
      if (n < 1000) return Math.round(n) + ' ms';
      return (n / 1000).toFixed(2) + ' s';
    }

    function fmtSpeed(value) {
      var n = Number(value);
      if (value === null || value === undefined || value === '' || !Number.isFinite(n) || n <= 0) return '—';
      return n.toFixed(1);
    }

    function fmtPct(value) {
      var n = Number(value);
      if (value === null || value === undefined || value === '' || !Number.isFinite(n)) return '—';
      return n.toFixed(0) + '%';
    }

    function fmtClock(ms) {
      var n = Number(ms);
      if (!Number.isFinite(n) || n <= 0) return '—';
      var d = new Date(n);
      function pad(v) { return String(v).padStart(2, '0'); }
      return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
    }

    var ui = null;
    var panelOpen = false;
    var renderTimer = null;
    var POS_STORAGE_KEY = 'traeTokenMeter.overlayPosition';
    var VIEWPORT_MARGIN = 8;
    var RESERVED_PANEL_WIDTH = 364;
    var SPEED_FAST = 100;
    var SPEED_MEDIUM = 40;

    function speedTier(speed) {
      if (!Number.isFinite(speed) || speed <= 0) return null;
      if (speed >= SPEED_FAST) return { key: 'fast', label: 'FAST' };
      if (speed >= SPEED_MEDIUM) return { key: 'medium', label: 'MID' };
      return { key: 'slow', label: 'SLOW' };
    }

    function byId(root, id) {
      return root.querySelector('#' + id);
    }

    function setText(el, value) {
      if (el) el.textContent = value == null ? '—' : String(value);
    }

    function getViewport() {
      var width = 0;
      var height = 0;
      try {
        if (typeof window !== 'undefined') {
          width = window.innerWidth || 0;
          height = window.innerHeight || 0;
        }
        if ((!width || !height) && typeof document !== 'undefined' && document.documentElement) {
          width = width || document.documentElement.clientWidth || 0;
          height = height || document.documentElement.clientHeight || 0;
        }
      } catch (e) { /* ignore */ }
      return { width: width, height: height };
    }

    function readSavedPosition() {
      try {
        if (typeof localStorage === 'undefined') return null;
        var raw = localStorage.getItem(POS_STORAGE_KEY);
        if (!raw) return null;
        var parsed = JSON.parse(raw);
        if (parsed && Number.isFinite(Number(parsed.right)) && Number.isFinite(Number(parsed.bottom))) {
          return { right: Number(parsed.right), bottom: Number(parsed.bottom) };
        }
      } catch (e) { /* ignore */ }
      return null;
    }

    function savePosition(right, bottom) {
      try {
        if (typeof localStorage === 'undefined') return;
        localStorage.setItem(POS_STORAGE_KEY, JSON.stringify({ right: Math.round(right), bottom: Math.round(bottom) }));
      } catch (e) { /* ignore */ }
    }

    function applyHostPosition(host, right, bottom) {
      host.style.right = Math.round(right) + 'px';
      host.style.bottom = Math.round(bottom) + 'px';
      host.style.left = 'auto';
      host.style.top = 'auto';
    }

    function clampHostPosition(host, right, bottom) {
      var vp = getViewport();
      if (!vp.width || !vp.height) {
        return { right: Math.max(VIEWPORT_MARGIN, right), bottom: Math.max(VIEWPORT_MARGIN, bottom) };
      }
      // 预留展开面板的宽度，避免胶囊被拖到最左侧后展开面板超出视口
      var width = Math.min(RESERVED_PANEL_WIDTH, Math.max(120, vp.width - VIEWPORT_MARGIN * 2));
      var height = 36;
      try {
        var rect = host.getBoundingClientRect();
        if (rect) {
          width = Math.max(rect.width || 0, width);
          height = rect.height || height;
        }
      } catch (e) { /* ignore */ }
      var maxRight = Math.max(VIEWPORT_MARGIN, vp.width - width - VIEWPORT_MARGIN);
      var maxBottom = Math.max(VIEWPORT_MARGIN, vp.height - height - VIEWPORT_MARGIN);
      return {
        right: Math.min(Math.max(VIEWPORT_MARGIN, right), maxRight),
        bottom: Math.min(Math.max(VIEWPORT_MARGIN, bottom), maxBottom)
      };
    }

    function fitPanelHeight(host) {
      try {
        var sh = host && host.shadowRoot;
        if (!sh) return;
        var panel = byId(sh, 'tm-panel');
        var pill = byId(sh, 'tm-pill');
        if (!panel || !pill) return;
        var vp = getViewport();
        var rect = pill.getBoundingClientRect();
        if (!vp.height || !rect) return;
        var available = rect.top - VIEWPORT_MARGIN - 8;
        var maxHeight = Math.floor(Math.min(640, Math.max(160, available)));
        panel.style.maxHeight = maxHeight + 'px';
      } catch (e) { /* ignore */ }
    }

    function setPanelOpen(host, wrap, open) {
      panelOpen = !!open;
      if (panelOpen) {
        try {
          var vp = getViewport();
          var shadow = host && host.shadowRoot;
          var pill = shadow ? byId(shadow, 'tm-pill') : null;
          var pillRect = pill ? pill.getBoundingClientRect() : null;
          var hostRect = host.getBoundingClientRect();
          if (vp.width && vp.height && pillRect && hostRect) {
            var available = pillRect.top - VIEWPORT_MARGIN - 8;
            // 胶囊太靠上时先下移胶囊，保证展开面板顶部不出视口
            if (available < 220) {
              var right = vp.width - hostRect.right;
              var bottom = vp.height - hostRect.bottom;
              var moved = clampHostPosition(host, right, bottom - (220 - available));
              applyHostPosition(host, moved.right, moved.bottom);
              savePosition(moved.right, moved.bottom);
            }
          }
        } catch (e) { /* ignore */ }
      }
      wrap.classList.toggle('open', panelOpen);
      if (panelOpen) fitPanelHeight(host);
    }

    function ensureUi() {
      if (ui) return ui;
      if (typeof document === 'undefined' || !document.body) return null;
      try {
        var host = document.getElementById('trae-token-meter-host');
        if (!host) {
          host = document.createElement('div');
          host.id = 'trae-token-meter-host';
          host.style.cssText = 'position:fixed;right:16px;bottom:38px;z-index:2147483000;pointer-events:none;';
          document.body.appendChild(host);
        }
        var shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
        buildPanelDom(shadow);
        var wrap = byId(shadow, 'tm-wrap');
        var pill = byId(shadow, 'tm-pill');
        var close = byId(shadow, 'tm-close');

        // 恢复上次拖动后的位置（窗口尺寸变化时会重新夹紧）
        var saved = readSavedPosition();
        if (saved) {
          var restored = clampHostPosition(host, saved.right, saved.bottom);
          applyHostPosition(host, restored.right, restored.bottom);
        }

        var drag = null;
        var suppressClick = false;

        function onPointerMove(e) {
          if (!drag) return;
          var dx = e.clientX - drag.startX;
          var dy = e.clientY - drag.startY;
          if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 4) {
            drag.moved = true;
            pill.classList.add('tm-dragging');
          }
          if (!drag.moved) return;
          try { e.preventDefault(); } catch (err) { /* ignore */ }
          var next = clampHostPosition(host, drag.startRight - dx, drag.startBottom - dy);
          applyHostPosition(host, next.right, next.bottom);
          drag.lastRight = next.right;
          drag.lastBottom = next.bottom;
          if (panelOpen) fitPanelHeight(host);
        }

        function onPointerUp() {
          if (!drag) return;
          var state = drag;
          drag = null;
          pill.classList.remove('tm-dragging');
          try { pill.releasePointerCapture(state.pointerId); } catch (err) { /* ignore */ }
          if (state.moved) {
            suppressClick = true;
            savePosition(state.lastRight, state.lastBottom);
            setTimeout(function () { suppressClick = false; }, 0);
          }
        }

        pill.addEventListener('pointerdown', function (e) {
          if (e.button !== undefined && e.button !== 0) return;
          try {
            var vp = getViewport();
            var rect = host.getBoundingClientRect();
            var startRight = vp.width && rect ? vp.width - rect.right : 16;
            var startBottom = vp.height && rect ? vp.height - rect.bottom : 38;
            drag = {
              pointerId: e.pointerId,
              startX: e.clientX,
              startY: e.clientY,
              startRight: startRight,
              startBottom: startBottom,
              moved: false,
              lastRight: startRight,
              lastBottom: startBottom
            };
            try { pill.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
          } catch (err) {
            drag = null;
          }
        });
        pill.addEventListener('pointermove', onPointerMove);
        pill.addEventListener('pointerup', onPointerUp);
        pill.addEventListener('pointercancel', onPointerUp);

        pill.addEventListener('click', function (e) {
          try {
            e.preventDefault();
            e.stopPropagation();
            if (suppressClick) { suppressClick = false; return; }
            setPanelOpen(host, wrap, !panelOpen);
          } catch (err) { /* ignore */ }
        });
        close.addEventListener('click', function (e) {
          try {
            e.preventDefault();
            e.stopPropagation();
            setPanelOpen(host, wrap, false);
          } catch (err) { /* ignore */ }
        });

        if (typeof window !== 'undefined' && window.addEventListener) {
          window.addEventListener('resize', function () {
            try {
              if (!ui || !ui.host) return;
              var vp = getViewport();
              var rect = ui.host.getBoundingClientRect();
              if (!vp.width || !vp.height || !rect) return;
              var clamped = clampHostPosition(ui.host, vp.width - rect.right, vp.height - rect.bottom);
              applyHostPosition(ui.host, clamped.right, clamped.bottom);
              if (panelOpen) fitPanelHeight(ui.host);
            } catch (err) { /* ignore */ }
          });
        }

        ui = { host: host, shadow: shadow, wrap: wrap, pill: pill };
        renderUi();
        return ui;
      } catch (err) {
        return null;
      }
    }

    function clearHistoryRows(historyEl) {
      var nodes = historyEl.querySelectorAll('.tm-hrow:not(.tm-hhead), .tm-empty');
      for (var i = 0; i < nodes.length; i++) nodes[i].parentNode.removeChild(nodes[i]);
    }

    function renderUi() {
      var view = ensureUi();
      if (!view) return;
      var shadow = view.shadow;
      var st = getPublicState();
      var turn = st.turn;
      var ctx = st.context;
      var totals = st.totals;

      var speed = turn.tokPerSec != null ? turn.tokPerSec : turn.overallTokPerSec;
      var hasSpeed = Number.isFinite(speed) && speed > 0;
      var status = turn.status || 'idle';
      var tier = speedTier(speed);
      var active = status === 'in_progress' || status === 'queuing';

      // 悬浮胶囊：速度文字 + 声浪条 + 上下文圆环（无数据时显示占位符，保持布局稳定）
      setText(byId(shadow, 'tm-pill-text'), (hasSpeed ? speed.toFixed(1) : '0.0') + ' tok/s');

      // 声浪条：生成中随速度档位跳动（速度越快频率越高）；错误红
      // 待机时 4 根条分别显示最近 4 次调用的速度档位色（无记录的条为灰色）
      var eqClass = 'tm-eq';
      var eqTier = tier || (active && lastTierKey ? { key: lastTierKey } : null);
      if (tier) lastTierKey = tier.key;
      if (status === 'error') {
        eqClass += ' error';
      } else if (active && eqTier) {
        eqClass += ' busy ' + eqTier.key;
      } else if (active) {
        eqClass += ' busy';
      }
      var eqEl = byId(shadow, 'tm-pill-eq');
      if (eqEl) {
        eqEl.className = status === 'error' ? eqClass + ' error' : (active ? eqClass : eqClass + ' idle');
        var eqBars = eqEl.getElementsByTagName('i');
        if (!active && status !== 'error' && eqBars.length) {
          // 待机：按历史记录逐条着色
          var EQ_TIER_COLORS = { fast: '#3ddc97', medium: '#f6c453', slow: '#ff6b6b' };
          var recent = (st.history || []).slice(-4);
          for (var b = 0; b < eqBars.length; b++) {
            var rec = recent[recent.length - eqBars.length + b];
            var t = rec ? speedTier(rec.tokPerSec || rec.overallTokPerSec) : null;
            eqBars[b].style.color = t ? EQ_TIER_COLORS[t.key] : '#667085';
          }
        } else {
          // 生成中 / 出错：清除逐条颜色，回退到档位 currentColor
          for (var c = 0; c < eqBars.length; c++) eqBars[c].style.color = '';
        }
      }

      // 上下文圆环：按使用率填充并分档着色（<60% 安全 / 60~85% 注意 / >85% 告警）；无数据时显示空环 + 占位符
      var ctxWrap = byId(shadow, 'tm-pill-ctx');
      var ringEl = byId(shadow, 'tm-pill-ring');
      var pctEl = byId(shadow, 'tm-pill-pct');
      if (ctxWrap && ringEl && pctEl) {
        if (ctx.percent === null || ctx.percent === undefined) {
          ctxWrap.style.display = '';
          ringEl.style.setProperty('--p', '0');
          ringEl.className = 'tm-ring empty';
          setText(pctEl, '0%');
        } else {
          ctxWrap.style.display = '';
          ringEl.style.setProperty('--p', String(Math.max(0, Math.min(100, ctx.percent))));
          ringEl.className = 'tm-ring ' + (ctx.percent >= 85 ? 'danger' : ctx.percent >= 60 ? 'warn' : 'safe');
          setText(pctEl, fmtPct(ctx.percent));
        }
      }

      // 面板头部状态点：随速度分层变色；生成中变为旋转光圈；错误红 / 空闲灰
      var dotClass = 'tm-dot';
      if (status === 'error') {
        dotClass += ' error';
      } else if (!st.eventsReceived) {
        dotClass += ' idle';
      } else if (tier) {
        dotClass += ' ' + tier.key;
        if (active) dotClass += ' busy';
      } else if (active) {
        dotClass += ' busy';
      } else {
        dotClass += ' idle';
      }
      var headDot = byId(shadow, 'tm-dot');
      if (headDot) headDot.className = dotClass;

      // 面板头部
      setText(byId(shadow, 'tm-model'), st.model || turn.model || '—');
      setText(byId(shadow, 'tm-speed'), hasSpeed ? speed.toFixed(1) : '—');
      var tierEl = byId(shadow, 'tm-tier');
      if (tierEl) {
        tierEl.textContent = tier ? tier.label : '—';
        tierEl.className = 'tm-tier' + (tier ? ' ' + tier.key : '');
        tierEl.style.visibility = tier ? 'visible' : 'hidden';
      }
      var speedSub = '等待用量事件';
      if (turn.tokPerSec != null) {
        speedSub = turn.overallTokPerSec != null
          ? '整体 ' + fmtSpeed(turn.overallTokPerSec) + ' tok/s'
          : '流式输出中';
      } else if (turn.overallTokPerSec != null) {
        speedSub = '整体 ' + fmtSpeed(turn.overallTokPerSec) + ' tok/s';
      } else if (active) {
        speedSub = '模型生成中…';
      }
      var speedSubEl = byId(shadow, 'tm-speed-sub');
      setText(speedSubEl, speedSub);
      if (speedSubEl) speedSubEl.title = '整体速度含首字等待：按首 token → 完成计算';

      setText(byId(shadow, 'tm-ttft'), fmtMs(turn.ttftMs));
      setText(byId(shadow, 'tm-decode'), fmtMs(turn.decodeMs));
      setText(byId(shadow, 'tm-client-ttft'), fmtMs(turn.clientTtftMs));
      setText(byId(shadow, 'tm-turn'), fmtMs(turn.durationMs));

      // 上下文
      setText(byId(shadow, 'tm-ctx-pct'), ctx.percent !== null && ctx.percent !== undefined ? fmtPct(ctx.percent) : '—');
      var pctNum = Number(ctx.percent);
      var bar = byId(shadow, 'tm-ctx-bar');
      if (bar) {
        bar.style.width = (Number.isFinite(pctNum) ? Math.max(0, Math.min(100, pctNum)) : 0) + '%';
        bar.className = 'tm-bar-fill' + (Number.isFinite(pctNum) && pctNum >= 85 ? ' danger' : (Number.isFinite(pctNum) && pctNum >= 60 ? ' warn' : ''));
      }
      var ctxDetail = '暂无用量';
      if (ctx.usedTokens != null && ctx.maxTokens != null) {
        ctxDetail = fmtK(ctx.usedTokens) + ' / ' + fmtK(ctx.maxTokens) + ' tokens (' + fmtPct(ctx.percent) + ')';
      } else if (ctx.maxTokens != null) {
        ctxDetail = '窗口 ' + fmtK(ctx.maxTokens) + ' · 等待中';
      }
      setText(byId(shadow, 'tm-ctx-detail'), ctxDetail);

      var ctxChips = byId(shadow, 'tm-ctx-chips');
      if (ctxChips) {
        while (ctxChips.firstChild) ctxChips.removeChild(ctxChips.firstChild);
        var breakdown = ctx.breakdown || [];
        for (var i = 0; i < breakdown.length && i < 6; i++) {
          var chip = document.createElement('span');
          chip.className = 'tm-chip';
          chip.textContent = (breakdown[i].displayType || 'context') + ' ' + fmtCompact(breakdown[i].tokens);
          ctxChips.appendChild(chip);
        }
      }

      // 最近一次调用
      setText(byId(shadow, 'tm-out'), fmtNum(turn.outputTokens));
      setText(byId(shadow, 'tm-in'), fmtNum(turn.inputTokens));
      setText(byId(shadow, 'tm-cache'), fmtNum(turn.cacheReadTokens));
      setText(byId(shadow, 'tm-reason'), fmtNum(turn.reasoningTokens));
      var total = turn.totalTokens != null
        ? turn.totalTokens
        : ((Number(turn.inputTokens) || 0) + (Number(turn.outputTokens) || 0) || null);
      setText(byId(shadow, 'tm-total'), fmtNum(total));
      setText(byId(shadow, 'tm-overall'), turn.overallTokPerSec != null ? fmtSpeed(turn.overallTokPerSec) + ' tok/s' : '—');
      setText(byId(shadow, 'tm-status'), turn.status || '—');
      setText(byId(shadow, 'tm-credits'), turn.credits != null ? fmtNum(turn.credits) : '—');

      // 会话统计
      setText(byId(shadow, 'tm-s-calls'), totals.calls || 0);
      setText(byId(shadow, 'tm-s-in'), fmtCompact(totals.inputTokens));
      setText(byId(shadow, 'tm-s-out'), fmtCompact(totals.outputTokens));
      setText(byId(shadow, 'tm-s-cache'), fmtCompact(totals.cacheReadTokens));
      setText(byId(shadow, 'tm-s-avg'), st.avgSpeed != null ? fmtSpeed(st.avgSpeed) + ' tok/s' : '—');
      setText(byId(shadow, 'tm-s-peak'), st.peakSpeed != null ? fmtSpeed(st.peakSpeed) + ' tok/s' : '—');

      // 历史记录
      var historyEl = byId(shadow, 'tm-history');
      if (historyEl) {
        clearHistoryRows(historyEl);
        var history = st.history || [];
        if (!history.length) {
          var empty = document.createElement('div');
          empty.className = 'tm-empty';
          empty.textContent = '发送一条消息后显示调用记录';          historyEl.appendChild(empty);
        } else {
          for (var j = history.length - 1; j >= 0; j--) {
            var h = history[j];
            var row = document.createElement('div');
            row.className = 'tm-hrow';
            var cells = [
              { text: fmtClock(h.at), cls: '' },
              { text: h.model || '—', cls: 'tm-model' },
              { text: fmtCompact(h.outputTokens), cls: 'tm-num' },
              { text: h.tokPerSec != null ? fmtSpeed(h.tokPerSec) + ' tok/s' : '—', cls: 'tm-num' },
              { text: fmtMs(h.ttftMs), cls: 'tm-num' },
              { text: fmtPct(h.contextPercent), cls: 'tm-num' }
            ];
            for (var k = 0; k < cells.length; k++) {
              var span = document.createElement('span');
              span.className = cells[k].cls;
              span.textContent = cells[k].text;
              row.appendChild(span);
            }
            historyEl.appendChild(row);
          }
        }
      }
    }

    function scheduleRender() {
      if (renderTimer) return;
      renderTimer = setTimeout(function () {
        renderTimer = null;
        try { renderUi(); } catch (e) { /* ignore */ }
      }, 50);
    }

    function mountWhenReady() {
      if (typeof document === 'undefined') return;
      if (ensureUi()) return;
      setTimeout(mountWhenReady, 250);
    }
    mountWhenReady();

    // ------------------------------------------------------------------
    // Hook 入口（由 Trae 渲染包的两处分发点调用）
    // ------------------------------------------------------------------

    function onStreamEvent(event, payload, ctx) {
      try {
        if (!TYPES[event] || !payload || typeof payload !== 'object') return;
        var sessionId = null;
        try {
          sessionId = (ctx && (ctx.sessionId || ctx.session_id))
            || payload.session_id || payload.sessionId || payload.chat_session_id || null;
        } catch (e) { /* ignore */ }
        var msg = {
          at: Date.now(),
          event: event,
          sessionId: sessionId ? String(sessionId) : null,
          payload: shapeFor(event, payload)
        };
        if (handleMessage(msg)) scheduleRender();
      } catch (e) { /* 不影响 Trae 原逻辑 */ }
    }
    onStreamEvent.__ttmInstalled = true;
    globalThis[HOOK_NAME] = onStreamEvent;

    // 调试 / 无 UI 环境测试入口
    globalThis.__TRAE_TOKEN_METER__ = {
      getState: getPublicState,
      reset: function () { resetSession(null); scheduleRender(); },
      toggle: function () {
        if (ui && ui.wrap) setPanelOpen(ui.host, ui.wrap, !panelOpen);
      }
    };
  } catch (e) {
    // 静默失败：绝不影响 Trae 本身的运行
  }
})();
