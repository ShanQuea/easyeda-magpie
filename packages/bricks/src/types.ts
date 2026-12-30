export interface Text {
	zh: string;
	en: string;
}

export type BrickCategory = 'power' | 'mcu' | 'light' | 'display' | 'sensor' | 'input' | 'sound' | 'motor' | 'connector' | 'interface';

export type BrickStatus = 'official' | 'board-verified' | 'community' | 'draft';

export interface BrickPart {
	key: string;
	lcsc: string;
	/** 这颗料干什么，给人看的 */
	role: Text;
	/** 阻容的值，进 BOM 和说明 */
	value?: string;
	pins: Record<string, string>;
	/** 确认不用的脚 */
	noConnect?: string[];
	placement?: 'auto' | 'row';
	rotation?: 0 | 90 | 180 | 270;
	repeat?: boolean;
}

export interface PowerInPort {
	kind: 'power-in';
	net: string;
	voltage: [number, number];
	current: number;
	perUnit?: boolean;
	optional?: boolean;
	label?: Text;
}

export interface PowerOutPort {
	kind: 'power-out';
	net: string;
	voltage: number;
	current: number;
	currentMax?: number;
	from?: string;
	efficiency?: number;
	rail?: string;
	label?: Text;
}

export interface GroundPort {
	kind: 'ground';
	net: string;
}

export type Protocol = 'gpio' | 'pwm' | 'adc' | 'ws2812' | 'i2c' | 'uart' | 'spi' | 'usb';

export interface SignalPort {
	kind: 'signal';
	protocol: Protocol;
	direction: 'in' | 'out' | 'od' | 'bidir';
	nets: Record<string, string>;
	supply?: string;
	vih?: number | { ratio: number };
	drive?: number;
	maxInput?: number | { above: number };
	/** I2C 从机地址（7 位） */
	address?: number[];
	/** 自带上拉（I2C 模块板） */
	pullups?: boolean;
	needsPullup?: boolean;
	optional?: boolean;
	follows?: string;
	label?: Text;
}

/** 主控能分出去的一个引脚 */
export interface PoolPin {
	net: string;
	gpio: number;
	caps?: Protocol[];
	spi?: string;
	avoid?: Text;
}

export interface GpioPoolPort {
	kind: 'gpio-pool';
	supply: string;
	vih: number | { ratio: number };
	maxInput: number | { above: number };
	/** GPIO 矩阵：这些协议任意脚都能做 */
	anyPin?: Protocol[];
	internalPullup?: boolean;
	pins: PoolPin[];
}

export type Port = PowerInPort | PowerOutPort | GroundPort | SignalPort | GpioPoolPort;

export interface FirmwareSnippet {
	imports?: string[];
	globals?: string;
	setup?: string;
	loop?: string;
}

export interface PlaceHint {
	edge?: Record<string, 'plug' | 'near'>;
	cover?: { part: string; width: number; height: number; above: number };
	away?: BrickCategory[];
	reach?: boolean;
}

export interface BrickSource {
	/** 积木里的件，U1 */
	part: string;
	port: string;
	page: number;
	quote: string;
}

export interface Brick {
	id: string;
	version: string;
	category: BrickCategory;
	status: BrickStatus;
	name: Text;
	/** 给没学过电路的人看的一句话 */
	summary: Text;
	tags?: string[];
	author?: string;
	license?: string;
	/** 实板证据：照片、视频、下单记录 */
	evidence?: Array<{ kind: 'photo' | 'video' | 'order' | 'test'; url: string; note?: string }>;
	/** 参数出处 */
	sources?: BrickSource[];
	layout?: 'auto' | 'horizontal';
	/** 可重复积木（灯珠串）的数量 */
	count?: { default: number; min: number; max: number };
	parts: BrickPart[];
	ports: Record<string, Port>;
	amps?: Record<string, number>;
	place?: PlaceHint;
	notes?: Text[];
	firmware?: { micropython?: FirmwareSnippet; arduino?: FirmwareSnippet; arduino32?: FirmwareSnippet };
	sim?: { model: string; params?: Record<string, unknown> };
}
