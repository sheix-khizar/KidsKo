import { getValidToken, fetchWithTimeout } from './api';
import { getApiUrl } from './config';

export async function analyzeHomework(studentId: string, imageBase64: string, threadId?: string, prompt?: string) {
  const token = await getValidToken();
  const res = await fetchWithTimeout(
    `${getApiUrl()}/api/homework/analyze`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ studentId, imageBase64, threadId, prompt }),
    },
    45000
  );
  const data = await res.json();
  if (!res.ok) {
    const err: any = new Error(data.error || 'Could not analyze homework image.');
    err.status = res.status;
    throw err;
  }
  return data as { threadId: string; explanation: string; imageUrl?: string };
}
