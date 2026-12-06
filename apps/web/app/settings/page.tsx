import { ARTWORK_LANGUAGES } from "@rip-dvd/application";

import { ArchivingSettings } from "../../components/archiving-settings";
import { ArtworkLanguageSettings } from "../../components/artwork-language-settings";
import { EncodingProfilesManager } from "../../components/encoding-profiles";
import { NotificationSettings } from "../../components/notification-settings";
import { OpticalDriveOrderSettings } from "../../components/optical-drive-order-settings";

const languageNames = new Intl.DisplayNames("en", { type: "language" });
const languages = ARTWORK_LANGUAGES.map((code) => ({ code, name: languageNames.of(code) ?? code }))
  .sort((left, right) => left.name.localeCompare(right.name, "en"));

export default function SettingsPage() {
  return <main className="settings-page">
    <h1>Settings</h1>
    <nav className="settings-section-navigation" aria-label="Settings sections">
      <a href="#archiving">Archiving</a>
      <a href="#optical-drive-order">Optical Drive order</a>
      <a href="#artwork-language">Artwork language</a>
      <a href="#notifications">Notifications</a>
      <a href="#encoding-profiles">Encoding Profiles</a>
    </nav>
    <ArchivingSettings />
    <OpticalDriveOrderSettings />
    <ArtworkLanguageSettings languages={languages} />
    <NotificationSettings />
    <EncodingProfilesManager />
  </main>;
}
