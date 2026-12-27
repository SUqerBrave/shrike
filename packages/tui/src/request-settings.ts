import { RateLimitSchema, type ShrikeConfig } from '@shrike/schema';

interface Setting {
  label: string;
  value: string;
  path: string;
  adjust(direction: -1 | 1): void;
}

/** One ordering for keyboard navigation, editing and rendering. */
export function providerSettings(config: ShrikeConfig): Setting[] {
  const { maxInFlightRequests, rateLimits } = config.requestLimits;
  const providers = [...new Set([...Object.keys(config.providers), ...Object.keys(maxInFlightRequests)])].sort();
  const groups = [...new Set([
    ...providers.map(id => config.providers[id]?.rateLimitGroup ?? id), ...Object.keys(rateLimits),
  ])].sort();
  const settings: Setting[] = providers.map(id => ({
    label: id + ' 在途请求',
    value: String(maxInFlightRequests[id] ?? '∞'),
    path: 'requestLimits.maxInFlightRequests.' + id,
    adjust(direction) {
      const next = (maxInFlightRequests[id] ?? 0) + direction;
      if (next > 0) maxInFlightRequests[id] = next;
      else delete maxInFlightRequests[id];
    },
  }));
  settings.push({
    label: '限速排队上限',
    value: config.requestLimits.maxQueueWaitMs ? config.requestLimits.maxQueueWaitMs + 'ms' : '∞',
    path: 'requestLimits.maxQueueWaitMs',
    adjust(direction) {
      config.requestLimits.maxQueueWaitMs = Math.max(0, config.requestLimits.maxQueueWaitMs + direction * 5000);
    },
  });
  for (const group of groups) {
    const rule = rateLimits[group] ?? RateLimitSchema.parse({ mode: 'off' });
    const path = 'requestLimits.rateLimits.' + group + '.';
    const modes = ['off', 'fixed', 'adaptive'] as const;
    settings.push({
      label: group + ' 模式', value: rule.mode, path: path + 'mode',
      adjust(direction) {
        rule.mode = modes[(modes.indexOf(rule.mode) + direction + modes.length) % modes.length]!;
        rateLimits[group] = rule;
      },
    });
    for (const [field, label, step] of [
      ['requestsPerMinute', 'RPM', 5], ['tokensPerMinute', 'TPM', 10000], ['burst', '突发', 1],
    ] as const) {
      settings.push({
        label: group + ' ' + label, value: String(rule[field] ?? '∞'), path: path + field,
        adjust(direction) {
          const next = (rule[field] ?? 0) + direction * step;
          if (field === 'tokensPerMinute' && next <= 0) delete rule.tokensPerMinute;
          else rule[field] = Math.max(1, next);
          rateLimits[group] = rule;
        },
      });
    }
  }
  return settings;
}
