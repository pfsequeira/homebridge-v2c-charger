import type {
  API, CharacteristicValue, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service,
} from 'homebridge';

const PLUGIN_NAME = 'homebridge-v2c-charger';
const PLATFORM_NAME = 'V2CCharger';

const DEFAULT_NAME = 'Car Charger';
const DEFAULT_POLL_SECONDS = 10;
const MIN_POLL_SECONDS = 5;
const MAX_POLL_SECONDS = 300;
const CLOUD_BASE = 'https://v2c.cloud/kong/v2c_service';
const CLOUD_FALLBACK_POLL_MS = 60_000;
const CLOUD_MIN_GAP_MS = 2_000;
const CLOUD_DAILY_BUDGET = 900; // V2C allows 1000 calls per day; keep a margin.
const REQUEST_TIMEOUT_MS = 10_000;
const CONFIRM_DELAYS_MS = [2000, 3000, 5000, 8000, 12000];

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

interface ChargerData {
  locked: boolean;
  chargeState?: number;
  firmware?: string;
  id?: string;
  source: 'local' | 'cloud';
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Reads the V2C Trydan over the local network (GET /RealTimeData). Read-only. */
class LocalClient {
  constructor(private readonly host: string) {}

  async readRealTimeData(): Promise<ChargerData> {
    const res = await fetch(`http://${this.host}/RealTimeData`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new HttpError(res.status, `HTTP ${res.status} from /RealTimeData`);
    }
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(await res.text()) as Record<string, unknown>;
    } catch {
      throw new Error('RealTimeData is not valid JSON');
    }
    const locked = Number(json.Locked);
    if (locked !== 0 && locked !== 1) {
      throw new Error('RealTimeData has no valid "Locked" field');
    }
    const state = Number(json.ChargeState);
    return {
      locked: locked === 1,
      chargeState: Number.isNaN(state) ? undefined : state,
      firmware: typeof json.FirmwareVersion === 'string' ? json.FirmwareVersion : undefined,
      id: typeof json.ID === 'string' ? json.ID : undefined,
      source: 'local',
    };
  }
}

/** V2C Cloud API client (header "apikey"). Used for lock/unlock and, as a fallback, for reading the state. */
class CloudClient {
  private calls: number[] = [];
  private lastCall = 0;
  private chain: Promise<unknown> = Promise.resolve();
  rateLimit?: { limit?: number; remaining?: number };

  constructor(private readonly apiKey: string) {}

  /** Serializes cloud calls, spaces them out and enforces a daily budget. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(async () => {
      const wait = this.lastCall + CLOUD_MIN_GAP_MS - Date.now();
      if (wait > 0) {
        await sleep(wait);
      }
      const dayAgo = Date.now() - 24 * 3600_000;
      this.calls = this.calls.filter(t => t > dayAgo);
      if (this.calls.length >= CLOUD_DAILY_BUDGET) {
        throw new Error(`V2C Cloud daily budget of ${CLOUD_DAILY_BUDGET} calls reached; try again later`);
      }
      this.calls.push(Date.now());
      this.lastCall = Date.now();
      return fn();
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async request(method: 'GET' | 'POST', path: string): Promise<string> {
    return this.enqueue(async () => {
      const res = await fetch(CLOUD_BASE + path, {
        method,
        headers: { apikey: this.apiKey, Accept: '*/*' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const limitHeader = res.headers.get('ratelimit-limit');
      const remainingHeader = res.headers.get('ratelimit-remaining');
      this.rateLimit = {
        limit: limitHeader !== null && Number.isFinite(Number(limitHeader)) ? Number(limitHeader) : undefined,
        remaining: remainingHeader !== null && Number.isFinite(Number(remainingHeader)) ? Number(remainingHeader) : undefined,
      };
      const text = await res.text();
      if (!res.ok) {
        const hint = res.status === 401 ? ' (invalid API key)' : res.status === 403 ? ' (device not paired with this account)' : '';
        throw new HttpError(res.status, `V2C Cloud ${method} ${path.split('?')[0]} returned HTTP ${res.status}${hint}`);
      }
      return text;
    });
  }

  async pairings(): Promise<{ deviceId: string; tag?: string }[]> {
    const text = await this.request('GET', '/pairings/me');
    const json = JSON.parse(text) as unknown;
    const list = Array.isArray(json) ? json : [];
    return list
      .filter((p): p is Record<string, unknown> => typeof p === 'object' && p !== null && typeof (p as Record<string, unknown>).deviceId === 'string')
      .map(p => ({ deviceId: String(p.deviceId), tag: typeof p.tag === 'string' ? p.tag : undefined }));
  }

  async reported(deviceId: string): Promise<ChargerData> {
    const text = await this.request('GET', `/device/reported?deviceId=${encodeURIComponent(deviceId)}`);
    const json = JSON.parse(text) as Record<string, unknown>;
    const locked = Number(json.locked);
    if (locked !== 0 && locked !== 1) {
      throw new Error('V2C Cloud reported state has no valid "locked" field');
    }
    const state = Number(json.charge_state);
    return {
      locked: locked === 1,
      chargeState: Number.isNaN(state) ? undefined : state,
      firmware: typeof json.version === 'string' ? json.version : undefined,
      id: deviceId,
      source: 'cloud',
    };
  }

  /** POST /device/locked?deviceId=...&value=0|1 (0 = unlock, 1 = lock). */
  async setLocked(deviceId: string, locked: boolean): Promise<void> {
    await this.request('POST', `/device/locked?deviceId=${encodeURIComponent(deviceId)}&value=${locked ? 1 : 0}`);
  }
}

export = (api: API) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, V2CChargerPlatform);
};

class V2CChargerPlatform implements DynamicPlatformPlugin {
  private readonly cached: PlatformAccessory[] = [];
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private polling = false;
  private failures = 0;
  private last?: ChargerData;
  private lastCloudPoll = 0;
  private pending?: boolean;
  private commandChain: Promise<void> = Promise.resolve();
  private warnedRate = false;

  private readonly host: string;
  private readonly name: string;
  private readonly pollMs: number;
  private deviceId: string;
  private local?: LocalClient;
  private cloud?: CloudClient;
  private accessory?: PlatformAccessory;
  private lock?: Service;

  constructor(private readonly log: Logging, private readonly config: PlatformConfig, private readonly api: API) {
    const rawHost = typeof config.host === 'string' ? config.host.trim() : (typeof config.ip === 'string' ? config.ip.trim() : '');
    this.host = rawHost.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    this.name = typeof config.name === 'string' && config.name.trim() !== '' ? config.name.trim() : DEFAULT_NAME;
    this.deviceId = typeof config.deviceId === 'string' ? config.deviceId.trim() : '';
    const poll = Number(config.pollInterval ?? DEFAULT_POLL_SECONDS);
    const seconds = Number.isFinite(poll) ? Math.min(MAX_POLL_SECONDS, Math.max(MIN_POLL_SECONDS, Math.round(poll))) : DEFAULT_POLL_SECONDS;
    this.pollMs = seconds * 1000;

    api.on('didFinishLaunching', () => {
      this.launch().catch(e => this.log.error(`Startup failed: ${errMsg(e)}`));
    });
    api.on('shutdown', () => {
      this.stopped = true;
      if (this.timer) {
        clearTimeout(this.timer);
      }
    });
  }

  configureAccessory(accessory: PlatformAccessory) {
    this.cached.push(accessory);
  }

  private async launch() {
    const { Service: S, Characteristic: C, Categories } = this.api.hap;
    const apiKey = typeof this.config.apiKey === 'string' ? this.config.apiKey.trim() : '';
    const hostOk = /^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(this.host);
    if (this.host && !hostOk) {
      this.log.warn('Ignoring invalid "host": use the local IP address or host name of the charger, without http://.');
    }
    if (hostOk) {
      this.local = new LocalClient(this.host);
    }
    if (apiKey) {
      this.cloud = new CloudClient(apiKey);
    } else {
      this.log.warn('No V2C Cloud API key ("apiKey") configured: the lock state can be shown, but lock and unlock commands cannot be sent.');
    }
    if (!this.local && !this.cloud) {
      this.log.warn('Not configured: set "apiKey" (V2C Cloud) and/or "host" (local IP of the charger). The plugin will not start.');
      return;
    }

    if (this.cloud && !this.deviceId) {
      try {
        const pairings = await this.cloud.pairings();
        const localId = await this.localId();
        const match = localId ? pairings.find(p => p.deviceId === localId) : undefined;
        if (match) {
          this.deviceId = match.deviceId;
          this.log.info(`Using charger ${this.deviceId} (matched with the local charger ID)`);
        } else if (pairings.length === 1) {
          this.deviceId = pairings[0].deviceId;
          this.log.info(`Using the only charger paired with the V2C Cloud account: ${this.deviceId}`);
        } else if (pairings.length === 0) {
          this.log.error('No charger is paired with this V2C Cloud account.');
        } else {
          this.log.error(`Several chargers are paired with this V2C Cloud account (${pairings.map(p => p.deviceId).join(', ')}). Set "deviceId" in the plugin settings.`);
        }
      } catch (e) {
        this.log.error(`Could not list the chargers of the V2C Cloud account: ${errMsg(e)}`);
      }
    }
    if (this.cloud && !this.deviceId) {
      this.log.warn('No deviceId available: lock and unlock commands are disabled.');
      this.cloud = undefined;
      if (!this.local) {
        return;
      }
    }

    // Keep the 1.0.0 UUID (derived from the host) so an existing accessory is preserved.
    const uuidKey = hostOk ? this.host.toLowerCase() : this.deviceId.toLowerCase();
    const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${uuidKey}`);
    let accessory = this.cached.find(a => a.UUID === uuid);
    const isNew = accessory === undefined;
    if (!accessory) {
      accessory = new this.api.platformAccessory(this.name, uuid, Categories.DOOR_LOCK);
      this.log.info(`Creating accessory "${this.name}"`);
    }
    const stale = this.cached.filter(a => a !== accessory);
    if (stale.length) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    }
    accessory.displayName = this.name;
    const info = accessory.getService(S.AccessoryInformation)!;
    info.setCharacteristic(C.Name, this.name);
    info.setCharacteristic(C.Manufacturer, 'V2C');
    info.setCharacteristic(C.Model, 'Trydan');

    const lock = accessory.getService(S.LockMechanism) ?? accessory.addService(S.LockMechanism, this.name);
    lock.setCharacteristic(C.Name, this.name);
    if (!lock.testCharacteristic(C.ConfiguredName)) {
      lock.addCharacteristic(C.ConfiguredName);
    }
    lock.updateCharacteristic(C.ConfiguredName, this.name);
    lock.getCharacteristic(C.LockCurrentState).onGet(() => this.getCurrentState());
    lock.getCharacteristic(C.LockTargetState)
      .onGet(() => this.getTargetState())
      .onSet(value => this.setTargetState(value));
    this.lock = lock;
    this.accessory = accessory;

    if (isNew) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    } else {
      this.api.updatePlatformAccessories([accessory]);
    }
    const stateSource = this.local ? `local ${this.host} every ${this.pollMs / 1000} s${this.cloud ? ' (V2C Cloud fallback)' : ''}` : 'V2C Cloud every 60 s';
    this.log.info(`State source: ${stateSource}; commands: ${this.cloud ? 'V2C Cloud' : 'disabled'}`);
    void this.poll();
  }

  private async localId(): Promise<string | undefined> {
    if (!this.local) {
      return undefined;
    }
    try {
      return (await this.local.readRealTimeData()).id;
    } catch {
      return undefined;
    }
  }

  private scheduleNext() {
    if (this.stopped) {
      return;
    }
    this.timer = setTimeout(() => void this.poll(), this.local ? this.pollMs : CLOUD_FALLBACK_POLL_MS);
  }

  private async poll() {
    if (this.polling || this.stopped) {
      return;
    }
    this.polling = true;
    try {
      const data = await this.readState();
      if (data) {
        this.onData(data);
      }
    } finally {
      this.polling = false;
      this.scheduleNext();
    }
  }

  /**
   * Reads the state locally when possible. The cloud is used only when there is no local host,
   * or when the local read fails (then at most once every 60 s).
   */
  private async readState(): Promise<ChargerData | undefined> {
    if (this.local) {
      try {
        return await this.local.readRealTimeData();
      } catch (e) {
        if (!this.cloud) {
          this.noteFailure(e);
          return undefined;
        }
        if (this.failures === 0) {
          this.log.warn(`Cannot read charger ${this.host} locally (${errMsg(e)}); falling back to the V2C Cloud`);
        }
      }
    }
    if (!this.cloud) {
      return undefined;
    }
    if (this.local && Date.now() - this.lastCloudPoll < CLOUD_FALLBACK_POLL_MS) {
      return undefined;
    }
    this.lastCloudPoll = Date.now();
    try {
      return await this.cloud.reported(this.deviceId);
    } catch (e) {
      this.noteFailure(e);
      return undefined;
    }
  }

  private noteFailure(e: unknown) {
    this.failures++;
    if (this.failures === 1 || this.failures % 30 === 0) {
      this.log.warn(`Cannot read the charger state: ${errMsg(e)} (failed ${this.failures} time(s) in a row)`);
    }
  }

  private onData(data: ChargerData) {
    const { Characteristic: C } = this.api.hap;
    if (this.failures > 0) {
      this.log.info('Charger state can be read again');
    }
    this.failures = 0;
    const previous = this.last;
    if (!previous) {
      const info = this.accessory?.getService(this.api.hap.Service.AccessoryInformation);
      if (info && data.firmware) {
        info.updateCharacteristic(C.FirmwareRevision, data.firmware);
      }
      if (info && data.id) {
        info.updateCharacteristic(C.SerialNumber, data.id);
      }
      this.log.info(`Charger ${data.id ?? ''}: firmware ${data.firmware ?? 'unknown'}, currently ${data.locked ? 'locked' : 'unlocked'} (read from ${data.source})`);
    } else if (previous.locked !== data.locked && this.pending === undefined) {
      this.log.info(`Charger is now ${data.locked ? 'locked' : 'unlocked'} (changed outside HomeKit)`);
    }
    this.last = data;
    const remaining = this.cloud?.rateLimit?.remaining;
    if (remaining !== undefined && remaining < 100 && !this.warnedRate) {
      this.warnedRate = true;
      this.log.warn(`V2C Cloud daily rate limit: only ${remaining} calls left today`);
    }
    if (this.pending === undefined && this.lock) {
      this.updateLockCharacteristics(data.locked);
    }
  }

  private updateLockCharacteristics(locked: boolean) {
    const { Characteristic: C } = this.api.hap;
    this.lock?.updateCharacteristic(C.LockCurrentState, locked ? C.LockCurrentState.SECURED : C.LockCurrentState.UNSECURED);
    this.lock?.updateCharacteristic(C.LockTargetState, locked ? C.LockTargetState.SECURED : C.LockTargetState.UNSECURED);
  }

  private get offline() {
    return this.failures >= 3;
  }

  private getCurrentState(): CharacteristicValue {
    const { Characteristic: C } = this.api.hap;
    if (!this.last || this.offline) {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return this.last.locked ? C.LockCurrentState.SECURED : C.LockCurrentState.UNSECURED;
  }

  private getTargetState(): CharacteristicValue {
    const { Characteristic: C } = this.api.hap;
    if (!this.last || this.offline) {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    const locked = this.pending ?? this.last.locked;
    return locked ? C.LockTargetState.SECURED : C.LockTargetState.UNSECURED;
  }

  /** Answers HomeKit immediately; the command and its confirmation run in the background. */
  private setTargetState(value: CharacteristicValue) {
    const { Characteristic: C } = this.api.hap;
    if (!this.cloud) {
      this.log.error('Lock/unlock requested, but no V2C Cloud API key / deviceId is configured.');
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    const wantLocked = value === C.LockTargetState.SECURED;
    this.pending = wantLocked;
    const run = this.commandChain.then(() => this.applyLock(wantLocked));
    this.commandChain = run.catch(() => undefined);
  }

  private async applyLock(wantLocked: boolean) {
    const label = wantLocked ? 'Lock' : 'Unlock';
    this.pending = wantLocked;
    try {
      this.log.info(`${label} requested from HomeKit`);
      await this.cloud!.setLocked(this.deviceId, wantLocked);
      for (const delay of CONFIRM_DELAYS_MS) {
        await sleep(delay);
        const data = await this.readState();
        if (data) {
          this.failures = 0;
          this.last = data;
          if (data.locked === wantLocked) {
            this.log.info(`${label} confirmed by the charger`);
            return;
          }
        }
      }
      if (!this.local && this.cloud) {
        const data = await this.cloud.reported(this.deviceId).catch(() => undefined);
        if (data) {
          this.last = data;
          if (data.locked === wantLocked) {
            this.log.info(`${label} confirmed by the charger`);
            return;
          }
        }
      }
      this.log.warn(`${label} was sent to the V2C Cloud but the charger did not report ${wantLocked ? 'locked' : 'unlocked'} within 30 s`);
    } catch (e) {
      this.log.error(`${label} failed: ${errMsg(e)}`);
    } finally {
      this.pending = undefined;
      if (this.last) {
        this.updateLockCharacteristics(this.last.locked);
      }
    }
  }
}
