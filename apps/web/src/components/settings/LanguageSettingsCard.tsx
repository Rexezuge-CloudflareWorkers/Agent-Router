import { LanguageSelector } from '@rexezuge/web';
import { useTranslation } from 'react-i18next';
import { SUPPORTED_LANGUAGES } from '../../i18n';
import { Card, CardDescription, CardHeader, CardTitle } from '../ui/Card';
import { Field } from '../ui/Input';

export function LanguageSettingsCard({
  language,
  onLanguageChange,
  disabled,
}: {
  language: string;
  onLanguageChange: (lng: string) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>{t('settings.preferences', 'Preferences')}</CardTitle>
          <CardDescription>{t('settings.languageDescription', 'Choose your preferred display language.')}</CardDescription>
        </div>
      </CardHeader>
      <Field label={t('settings.language', 'Language')} htmlFor="user-language">
        <LanguageSelector
          value={language === 'unknown' ? null : language}
          onChange={onLanguageChange}
          supported={SUPPORTED_LANGUAGES}
          label={t('settings.selectLanguage', 'Select Language')}
          unknownLabel={t('settings.unknownLanguage', 'Unknown')}
          disabled={disabled}
          className="w-fit"
        />
      </Field>
    </Card>
  );
}
