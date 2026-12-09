// 手写的“资料员”输出：MP2315（MPS，Rev 1.01）Figure 9 的 5V/3A 典型应用。原文摘自该 PDF 第 10、12、13、14 页，
// 原理图在第 16 页（图）。测试和实机检查都用它代替付费模型
export const MP2315_PAGES: Record<number, string> = {
	1: 'MP2315 High Efficiency 3A, 24V, 500kHz Synchronous Step Down Converter NOT RECOMMENDED FOR NEW DESIGNS REFER TO MP2393',
	10: 'The error amplifier compares the FB pin voltage with the internal 0.8V reference (REF) and outputs a COMP voltage. When VIN is lower than 5.0V, the output decreases, a 0.1uF ceramic capacitor for decoupling purpose is required. Please use large enough pull up resistor connecting between VIN and EN to limit the EN input current',
	12: 'The external resistor divider is used to set the output voltage (see Typical Application on page 1). The T-type network is highly recommended, as Figure 4 shows. 3.3 40.2 12.7 33 4.2 44 5 40.2 7.5 20 5.5 44 Selecting the Inductor Adjust the AAM threshold by connecting a resistor from AAM pin to ground.',
	13: 'Ceramic capacitors with X5R or X7R dielectrics are highly recommended because of their low ESR and small temperature coefficients. For most applications, a 22μF capacitor is sufficient. The output capacitor (C2) is required to maintain the DC output voltage.',
	14: 'The recommended external BST diode is IN4148, and the BST cap is 0.1 ─ 1 μ F. 2) Keep the connection of input capacitor and IN pin as short and wide as possible. 3) Ensure all feedback connections are short and direct. Place the feedback resistors and compensation components as close to the chip as possible. 4) Route SW away from sensitive analog areas such as FB.',
	16: 'TYPICAL APPLICATION CIRCUITS Figure 9: Vo=5V, Io=3A Figure 10: Vo=3.3V, Io=3A',
};

const TABLE = '5 40.2 7.5 20 5.5 44';

export const MP2315_ANALYST = {
	partNumber: 'MP2315GJ-Z',
	applicability: {
		status: 'shared-family',
		explanation: 'The datasheet covers the MP2315 in TSOT23-8; the GJ-Z ordering suffix is not quoted in the supplied pages.',
		evidence: { source: 'page', page: 1, quote: 'MP2315 High Efficiency 3A, 24V, 500kHz Synchronous Step Down Converter' },
	},
	claims: [
		{ topic: 'lifecycle', requirement: 'MPS marks the MP2315 not recommended for new designs; MP2393 is the referenced replacement.', page: 1, basis: 'text', quote: 'NOT RECOMMENDED FOR NEW DESIGNS REFER TO MP2393', confidence: 'high' },
	],
	application: {
		title: 'Figure 9: Vo=5V, Io=3A',
		conditions: { vout: '5V', iout: '3A' },
		parts: [
			{ ref: 'C1', kind: 'capacitor', role: 'input capacitor', value: '22μF', pins: ['IN'], nets: ['IN', 'GND'], page: 13, basis: 'text', quote: 'For most applications, a 22μF capacitor is sufficient.' },
			{ ref: 'C2', kind: 'capacitor', role: 'output capacitor', value: '22μF', pins: [], nets: ['VOUT', 'GND'], page: 16, basis: 'figure' },
			{ ref: 'C2A', kind: 'capacitor', role: 'output capacitor', value: '22μF', pins: [], nets: ['VOUT', 'GND'], page: 16, basis: 'figure' },
			{ ref: 'L1', kind: 'inductor', role: 'output inductor', value: '5.5μH', pins: ['SW'], nets: ['SW', 'VOUT'], page: 12, basis: 'text', quote: TABLE },
			{ ref: 'R1', kind: 'resistor', role: 'feedback divider top', value: '40.2kΩ', pins: [], nets: ['VOUT', 'FBT'], page: 12, basis: 'text', quote: TABLE },
			{ ref: 'R2', kind: 'resistor', role: 'feedback divider bottom', value: '7.5kΩ', pins: [], nets: ['FBT', 'GND'], page: 12, basis: 'text', quote: TABLE },
			{ ref: 'Rt', kind: 'resistor', role: 'T-network series resistor to FB', value: '20kΩ', pins: ['FB'], nets: ['FB', 'FBT'], page: 12, basis: 'text', quote: 'The T-type network is highly recommended, as Figure 4 shows.' },
			{ ref: 'C4', kind: 'capacitor', role: 'VCC regulator decoupling', value: '0.1μF', pins: ['VCC'], nets: ['VCC', 'GND'], page: 10, basis: 'text', quote: 'a 0.1uF ceramic capacitor for decoupling purpose is required.' },
			{ ref: 'C5', kind: 'capacitor', role: 'bootstrap capacitor', value: '0.1μF', pins: ['BST', 'SW'], nets: ['BST', 'SW'], page: 14, basis: 'text', quote: 'the BST cap is 0.1 ─ 1 μ F.' },
			{ ref: 'R3', kind: 'resistor', role: 'EN pull-up from VIN', pins: ['EN'], nets: ['IN', 'EN'], page: 10, basis: 'text', quote: 'Please use large enough pull up resistor connecting between VIN and EN' },
			{ ref: 'R4', kind: 'resistor', role: 'AAM threshold resistor', pins: ['AAM'], nets: ['AAM', 'GND'], page: 12, basis: 'text', quote: 'Adjust the AAM threshold by connecting a resistor from AAM pin to ground.' },
		],
		ties: [],
		formulas: [
			{ kind: 'feedback-divider', expression: 'VOUT = 0.8V × (1 + R1/R2)', vref: '0.8V', top: 'R1', bottom: 'R2', page: 10, basis: 'text', quote: 'compares the FB pin voltage with the internal 0.8V reference' },
		],
		layout: [
			{ note: 'Keep the input capacitor to IN connection short and wide.', page: 14, basis: 'text', quote: 'Keep the connection of input capacitor and IN pin as short and wide as possible.' },
			{ note: 'Place the feedback resistors close to the chip.', page: 14, basis: 'text', quote: 'Place the feedback resistors and compensation components as close to the chip as possible.' },
			{ note: 'Route SW away from FB.', page: 14, basis: 'text', quote: 'Route SW away from sensitive analog areas such as FB.' },
		],
	},
	unknowns: ['R3 and R4 values are only shown in the Figure 9 schematic image.'],
};

/** MP2315 TSOT23-8 的符号引脚 */
export const MP2315_PINS = [
	{ number: '1', name: 'AAM' },
	{ number: '2', name: 'IN' },
	{ number: '3', name: 'SW' },
	{ number: '4', name: 'GND' },
	{ number: '5', name: 'BST' },
	{ number: '6', name: 'EN/SYNC' },
	{ number: '7', name: 'VCC' },
	{ number: '8', name: 'FB' },
];
