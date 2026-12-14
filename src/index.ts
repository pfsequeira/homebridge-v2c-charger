import type {
  API, CharacteristicValue, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service,
} from 'homebridge';

const PLUGIN_NAME = 'homebridge-v2c-charger';
const PLATFORM_NAME = 'V2CCharger';

const DEFAULT_NAME = 'Car Charger';
const DEFAULT_POLL_SECONDS = 10;
const MIN_POLL_SECONDS = 5;
const MAX_POLL_SECONDS = 300;
const REQUEST_TIMEOUT_MS = 8000;
const CONFIRM_DELAYS_MS = [1000, 2000, 3000, 5000];

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

interface ChargerData {
  locked: boolean;
  chargeState?: number;
  chargePower?: number;
  paused?: boolean;
  firmware?: string;
  id?: string;
}

/** Minimal client for the V2C Trydan local HTTP API (GET /RealTimeData, GET /write/Locked=0|1). */
class V2CClient {
  constructor(private readonly host: string) {}

  private async get(path: string): Promise<string> {
    const res = await fetch(`http://${this.host}${path}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { Accept: '*/*' },
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${path}`);
    }
    return text;
  }

  async readRealTimeData(): Promise<ChargerData> {
    const text = await this.get('/RealTimeData');
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error('RealTimeData is not valid JSON');
    }
    const locked = Number(json.Locked);
    if (locked !== 0 && locked !== 1) {
      throw new Error('RealTimeData has no valid "Locked" field');
    }
    const num = (v: unknown) => (v === undefined || v === null || Number.isNaN(Number(v)) ? undefined : Number(v));
    return {
      locked: locked === 1,
      chargeState: num(json.ChargeState),
      chargePower: num(json.ChargePower),
      paused: num(json.Paused) === undefined ? undefined : num(json.Paused) === 1,
      firmware: typeof json.FirmwareVersion === 'string' ? json.FirmwareVersion : undefined,
      id: typeof json.ID === 'string' ? json.ID : undefined,
    };
  }

  /** Sends the lock (true) or unlock (false) command. The charger answers with a short text body. */
  async setLocked(locked: boolean): Promise<void> {
    await this.get(`/write/Locked=${locked ? 1 : 0}`);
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
  private pending?: boolean;
  private commandChain: Promise<void> = Promise.resolve();

  private readonly host: string;
  private readonly name: string;
  private readonly pollMs: number;
  private client!: V2CClient;
  private accessory?: PlatformAccessory;
  private lock?: Service;

  constructor(private readonly log: Logging, private readonly config: PlatformConfig, private readonly api: API) {
    const rawHost = typeof config.host === 'string' ? config.host.trim() : (typeof config.ip === 'string' ? config.ip.trim() : '');
    this.host = rawHost.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    this.name = typeof config.name === 'string' && config.name.trim() !== '' ? config.name.trim() : DEFAULT_NAME;
    const poll = Number(config.pollInterval ?? DEFAULT_POLL_SECONDS);
    const seconds = Number.isFinite(poll) ? Math.min(MAX_POLL_SECONDS, Math.max(MIN_POLL_SECONDS, Math.round(poll))) : DEFAULT_POLL_SECONDS;
    this.pollMs = seconds * 1000;

    api.on('didFinishLaunching', () => this.launch());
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

  private launch() {
    const { Service: S, Characteristic: C, Categories } = this.api.hap;
    if (!/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(this.host)) {
      this.log.warn('Not configured: set "host" to the local IP address or host name of the V2C charger. The plugin will not start.');
      return;
    }
    this.client = new V2CClient(this.host);

    const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${this.host.toLowerCase()}`);
    let accessory = this.cached.find(a => a.UUID === uuid);
    const isNew = accessory === undefined;
    if (!accessory) {
      accessory = new this.api.platformAccessory(this.name, uuid, Categories.DOOR_LOCK);
      this.log.info(`Creating accessory "${this.name}" for charger ${this.host}`);
    }
    // Remove cached accessories that belong to another host.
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
    this.log.info(`Polling charger ${this.host} every ${this.pollMs / 1000} s`);
    void this.poll();
  }

  private scheduleNext() {
    if (this.stopped) {
      return;
    }
    this.timer = setTimeout(() => void this.poll(), this.pollMs);
  }

  private async poll() {
    if (this.polling || this.stopped) {
      return;
    }
    this.polling = true;
    try {
      const data = await this.client.readRealTimeData();
      this.onData(data);
    } catch (e) {
      this.failures++;
      if (this.failures === 1 || this.failures % 30 === 0) {
        this.log.warn(`Cannot read charger ${this.host}: ${errMsg(e)} (failed ${this.failures} time(s) in a row)`);
      }
    } finally {
      this.polling = false;
      this.scheduleNext();
    }
  }

  private onData(data: ChargerData) {
    const { Characteristic: C } = this.api.hap;
    if (this.failures > 0) {
      this.log.info(`Charger ${this.host} is reachable again`);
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
      this.log.info(`Charger ${this.host}: firmware ${data.firmware ?? 'unknown'}, currently ${data.locked ? 'locked' : 'unlocked'}`);
    } else if (previous.locked !== data.locked && this.pending === undefined) {
      this.log.info(`Charger is now ${data.locked ? 'locked' : 'unlocked'} (changed outside HomeKit)`);
    }
    this.last = data;
    if (this.pending === undefined && this.lock) {
      const current = data.locked ? C.LockCurrentState.SECURED : C.LockCurrentState.UNSECURED;
      this.lock.updateCharacteristic(C.LockCurrentState, current);
      this.lock.updateCharacteristic(C.LockTargetState, data.locked ? C.LockTargetState.SECURED : C.LockTargetState.UNSECURED);
    }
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

  private async setTargetState(value: CharacteristicValue) {
    const { Characteristic: C } = this.api.hap;
    const wantLocked = value === C.LockTargetState.SECURED;
    // Serialize commands so two quick taps are applied in order.
    const run = this.commandChain.then(() => this.applyLock(wantLocked));
    this.commandChain = run.catch(() => undefined);
    return run;
  }

  private async applyLock(wantLocked: boolean) {
    const { Characteristic: C } = this.api.hap;
    const label = wantLocked ? 'Lock' : 'Unlock';
    this.pending = wantLocked;
    try {
      if (this.last && this.last.locked === wantLocked && this.failures === 0) {
        this.log.debug(`${label}: charger is already ${wantLocked ? 'locked' : 'unlocked'}`);
        return;
      }
      this.log.info(`${label} requested from HomeKit`);
      await this.client.setLocked(wantLocked);
      for (const delay of CONFIRM_DELAYS_MS) {
        await sleep(delay);
        try {
          const data = await this.client.readRealTimeData();
          this.failures = 0;
          this.last = data;
          if (data.locked === wantLocked) {
            this.log.info(`${label} confirmed by the charger`);
            this.lock?.updateCharacteristic(C.LockCurrentState, wantLocked ? C.LockCurrentState.SECURED : C.LockCurrentState.UNSECURED);
            return;
          }
        } catch (e) {
          this.log.debug(`${label}: read-back failed: ${errMsg(e)}`);
        }
      }
      this.log.error(`${label} was sent but the charger did not report ${wantLocked ? 'Locked=1' : 'Locked=0'} afterwards`);
      if (this.last && this.lock) {
        this.lock.updateCharacteristic(C.LockCurrentState, this.last.locked ? C.LockCurrentState.SECURED : C.LockCurrentState.UNSECURED);
        this.lock.updateCharacteristic(C.LockTargetState, this.last.locked ? C.LockTargetState.SECURED : C.LockTargetState.UNSECURED);
      }
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    } catch (e) {
      if (e instanceof this.api.hap.HapStatusError) {
        throw e;
      }
      this.log.error(`${label} failed: ${errMsg(e)}`);
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    } finally {
      this.pending = undefined;
      if (this.last && this.lock) {
        this.lock.updateCharacteristic(C.LockCurrentState, this.last.locked ? C.LockCurrentState.SECURED : C.LockCurrentState.UNSECURED);
        this.lock.updateCharacteristic(C.LockTargetState, this.last.locked ? C.LockTargetState.SECURED : C.LockTargetState.UNSECURED);
      }
    }
  }
}
