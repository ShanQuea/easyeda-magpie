import { act } from './api';
import { toast } from './dom';

export async function sendPicture(file: File): Promise<void> {
	try {
		const bitmap = await createImageBitmap(file);
		const k = Math.min(1, 1200 / Math.max(bitmap.width, bitmap.height));
		const canvas = document.createElement('canvas');
		canvas.width = Math.round(bitmap.width * k);
		canvas.height = Math.round(bitmap.height * k);
		const c = canvas.getContext('2d')!;
		// 透明底当白底，描边时才分得清里外
		c.fillStyle = '#fff';
		c.fillRect(0, 0, canvas.width, canvas.height);
		c.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
		await act('picture', { name: file.name, data: canvas.toDataURL('image/png') });
	}
	catch {
		toast('这张图片打不开，换一张 PNG 或 JPG', true);
	}
}
