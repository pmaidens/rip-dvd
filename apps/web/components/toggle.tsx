import styles from "./toggle.module.css";

type ToggleProps = {
  label: string;
  checked: boolean;
  disabled?: boolean;
  "aria-describedby"?: string;
  onCheckedChange: (checked: boolean) => void;
};

export function Toggle({
  label,
  checked,
  disabled,
  "aria-describedby": describedBy,
  onCheckedChange,
}: ToggleProps) {
  return (
    <label className={styles.toggle}>
      <input
        className={styles.input}
        type="checkbox"
        role="switch"
        checked={checked}
        disabled={disabled}
        aria-describedby={describedBy}
        onChange={(event) => onCheckedChange(event.currentTarget.checked)}
      />
      <span className={styles.track} aria-hidden="true" />
      <span>{label}</span>
    </label>
  );
}
