import type { AnyRule } from '../engine/types';
import adr001 from './adr-001-i2c-address';
import bom001 from './bom-001-merge-equivalent';
import bom002 from './bom-002-assembly-parts';
import bom003 from './bom-003-basic-alternative';
import bom004 from './bom-004-supply';
import bom005 from './bom-005-no-footprint';
import can001 from './can-001-termination';
import dec001 from './dec-001-decoupling';
import drt001 from './drt-001-capacitor-voltage';
import esd001 from './esd-001-interface';
import led001 from './led-001-current';
import mos001 from './mos-001-gate-pulldown';
import net001 from './net-001-similar-names';
import net002 from './net-002-single-pin';
import net003 from './net-003-same-net';
import net004 from './net-004-pin-name-net';
import net005 from './net-005-array-pins';
import pcb001 from './pcb-001-track-current';
import pcb002 from './pcb-002-decoupling-distance';
import pcb003 from './pcb-003-crystal-distance';
import pcb004 from './pcb-004-via-current';
import pcb005 from './pcb-005-outline';
import pcb006 from './pcb-006-sync';
import pcb007 from './pcb-007-drill-density';
import pcb008 from './pcb-008-clearance';
import pcb009 from './pcb-009-via-in-pad';
import pcb010 from './pcb-010-sensor-heat';
import pu001 from './pu-001-i2c-pullup';
import pwr001 from './pwr-001-output-voltage';
import pwr002 from './pwr-002-input-range';
import pwr003 from './pwr-003-unpowered';
import pwr004 from './pwr-004-enable';
import pwr005 from './pwr-005-ldo-heat';
import pwr006 from './pwr-006-output-current';
import usb001 from './usb-001-typec-cc';
import usb002 from './usb-002-dp-pullup';
import usb003 from './usb-003-stm32-boot0';
import xtal001 from './xtal-001-load-caps';

/** 内置规则，顺序即报告中的默认顺序 */
export const builtinRules: AnyRule[] = [
	pwr001,
	pwr002,
	pwr003,
	pwr004,
	pwr005,
	pwr006,
	net001,
	net002,
	net003,
	net004,
	net005,
	dec001,
	pu001,
	adr001,
	xtal001,
	usb001,
	usb002,
	usb003,
	esd001,
	can001,
	mos001,
	led001,
	drt001,
	bom001,
	bom002,
	bom003,
	bom004,
	bom005,
	pcb006,
	pcb005,
	pcb001,
	pcb004,
	pcb002,
	pcb003,
	pcb007,
	pcb008,
	pcb009,
	pcb010,
];
