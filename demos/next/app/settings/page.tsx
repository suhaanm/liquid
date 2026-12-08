import { cookies } from 'next/headers';
import SettingsForm from '@/components/SettingsForm';
import { currentUser } from '@/lib/store';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Settings' };

export default async function SettingsPage() {
  const user = currentUser((await cookies()).get('demo_user')?.value);
  return <SettingsForm defaultName={user.name} />;
}
