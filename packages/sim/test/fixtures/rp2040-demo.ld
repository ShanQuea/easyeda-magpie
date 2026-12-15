MEMORY { FLASH (rx) : ORIGIN = 0x10000000, LENGTH = 2M  RAM (rwx) : ORIGIN = 0x20000000, LENGTH = 256K }
ENTRY(entry)
SECTIONS {
	.text : { KEEP(*(.entry)) *(.text*) *(.rodata*) } > FLASH
	/DISCARD/ : { *(.data*) *(.bss*) *(.ARM.*) *(.comment) }
}
