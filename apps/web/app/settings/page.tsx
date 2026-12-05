import { ArchivingSettings } from "../../components/archiving-settings";
import { EncodingProfilesManager } from "../../components/encoding-profiles";
import { NotificationSettings } from "../../components/notification-settings";
import { OpticalDriveOrderSettings } from "../../components/optical-drive-order-settings";

export default function SettingsPage() {
  return <main className="settings-page">
    <h1>Settings</h1>
    <nav className="settings-section-navigation" aria-label="Settings sections">
      <a href="#archiving">Archiving</a>
      <a href="#optical-drive-order">Optical Drive order</a>
      <a href="#notifications">Notifications</a>
      <a href="#encoding-profiles">Encoding Profiles</a>
    </nav>
    <ArchivingSettings />
    <OpticalDriveOrderSettings />
    <NotificationSettings />
    <EncodingProfilesManager />
  </main>;
}
