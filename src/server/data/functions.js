// The functions raw SQL may call. An allowlist, not a deny-list: databases have functions that run SQL text
// (Postgres ts_stat / ts_rewrite / query_to_xml, Snowflake RESULT_SCAN / IDENTIFIER), read files or logs (T-SQL
// fn_get_audit_file, fn_dblog), reach other servers (dblink, OPENQUERY, BigQuery EXTERNAL_QUERY) or other schemas'
// functions, and a deny-list can never name them all. These are the ordinary scalar, aggregate, window, date, string,
// math, JSON and array functions analytic queries use, in every dialect Liquid parses. A connector's
// "allowFunctions" adds more (an extension's function, one of your own), as "name" or "schema.name".

const words = (s) => s.trim().split(/\s+/);

export const SAFE_FUNCTIONS = new Set(words(`
  count sum avg min max stddev stddev_pop stddev_samp variance var_pop var_samp var varp stdev stdevp bool_and bool_or
  every array_agg string_agg json_agg jsonb_agg json_object_agg jsonb_object_agg group_concat listagg percentile_cont
  percentile_disc mode median corr covar_pop covar_samp regr_slope regr_intercept regr_count regr_r2 regr_avgx regr_avgy
  regr_sxx regr_syy regr_sxy bit_and bit_or bit_xor approx_count_distinct approx_percentile approx_quantiles any_value
  count_big count_if countif logical_and logical_or arbitrary json_arrayagg json_objectagg array_concat_agg kurtosis
  skewness checksum_agg grouping grouping_id
  row_number rank dense_rank percent_rank cume_dist ntile lag lead first_value last_value nth_value ratio_to_report
  coalesce nullif greatest least ifnull isnull nvl nvl2 iif if choose decode zeroifnull nullifzero equal_null
  abs ceil ceiling floor round trunc truncate mod power pow sqrt cbrt exp ln log log10 log2 sign pi degrees radians sin
  cos tan asin acos atan atan2 atan2d cot sinh cosh tanh asinh acosh atanh div width_bucket square gcd lcm factorial
  random rand scale min_scale trim_scale safe_divide ieee_divide is_nan is_inf
  length char_length character_length octet_length bit_length len datalength lower upper lcase ucase initcap trim ltrim
  rtrim btrim lpad rpad substr substring left right mid replace reverse repeat replicate space concat concat_ws position
  strpos instr locate charindex patindex split_part translate format to_char to_number to_date to_timestamp ascii chr
  char nchar unicode md5 sha1 sha2 sha224 sha256 sha384 sha512 crc32 encode decode to_hex from_hex hex unhex bin oct conv
  regexp_replace regexp_match regexp_matches regexp_substr regexp_like regexp_instr regexp_count regexp_extract
  regexp_extract_all regexp_contains rlike starts_with startswith ends_with endswith contains_substr quote_ident
  quote_literal quote_nullable string_to_array array_to_string stuff str soundex difference levenshtein metaphone
  dmetaphone similarity word_similarity strict_word_similarity unaccent field find_in_set elt insert format_number
  normalize overlay split string_split split_to_table strtok editdistance jarowinkler_similarity collate collation
  uuid gen_random_uuid uuid_generate_v4 newid uuid_string to_base64 from_base64 base64_encode base64_decode_string
  printf quote glob like likely unlikely likelihood total iff div0 div0null object_agg array_unique_agg to_variant
  to_array to_object timediff timeadd try_to_boolean regexp_split_to_array pg_size_pretty isempty lower_inc upper_inc
  lower_inf upper_inf int4range int8range numrange tsrange tstzrange daterange range_merge substring_index time_format
  json_set json_insert json_replace json_remove json_merge_patch json_merge_preserve json_array_append
  json_array_insert strcmp bin_to_uuid uuid_to_bin json_group_array json_group_object json_patch json_tree safe_cast
  safe_divide struct
  now current_date current_timestamp current_time localtime localtimestamp date_trunc date_part datepart age make_date
  make_time make_timestamp make_timestamptz make_interval date time timestamp datetime date_add date_sub adddate subdate
  datediff date_diff timestampdiff timestamp_diff timestampadd timestamp_add timestamp_sub timestamp_trunc date_format
  str_to_date year month day dayofweek dayofmonth dayofyear dayname monthname week weekday weekofyear yearweek quarter
  hour minute second microsecond last_day from_unixtime unix_timestamp curdate curtime sysdate getdate getutcdate
  sysdatetime sysutcdatetime sysdatetimeoffset dateadd datename eomonth datefromparts datetimefromparts timefromparts
  convert_tz isfinite justify_days justify_hours justify_interval clock_timestamp statement_timestamp
  transaction_timestamp to_days from_days makedate maketime sec_to_time time_to_sec utc_date utc_time utc_timestamp
  date_bin timezone format_date format_timestamp format_datetime parse_date parse_timestamp parse_datetime
  date_from_unix_date unix_seconds unix_millis unix_micros unix_date convert_timezone to_varchar to_timestamp_ntz
  to_timestamp_tz to_timestamp_ltz try_to_date try_to_timestamp try_to_number try_to_decimal julianday strftime
  unixepoch period_add period_diff extract date_part_year switchoffset todatetimeoffset isdate isnumeric
  cast try_cast convert try_convert pg_typeof typeof num_nonnulls num_nulls to_decimal to_numeric to_double to_boolean
  to_json to_jsonb row_to_json array_to_json json_build_object jsonb_build_object json_build_array jsonb_build_array
  json_object jsonb_object json_array json_extract_path json_extract_path_text jsonb_extract_path jsonb_extract_path_text
  json_array_length jsonb_array_length json_typeof jsonb_typeof jsonb_set jsonb_set_lax jsonb_insert jsonb_strip_nulls
  json_strip_nulls jsonb_pretty jsonb_path_exists jsonb_path_match jsonb_path_query_first jsonb_path_query_array
  jsonb_concat json_extract json_unquote json_contains json_contains_path json_keys json_length json_valid json_value
  json_query json_type json_depth json_search json_overlaps json_quote isjson json_modify parse_json try_parse_json
  check_json get_path get object_construct object_construct_keep_null object_keys object_insert object_delete
  array_construct array_size json_extract_scalar json_extract_array json_extract_string_array json_value_array
  json_query_array to_json_string json_extract_string
  array_length cardinality array_position array_positions array_remove array_append array_prepend array_cat
  array_contains array_lower array_upper array_ndims array_dims array_fill array_replace trim_array array_distinct
  array_sort array_slice array_compact array_flatten array_reverse array_intersection array_except arrays_overlap
  array_max array_min array_join array_concat array_to_csv generate_array generate_date_array
  to_tsvector to_tsquery plainto_tsquery phraseto_tsquery websearch_to_tsquery ts_rank ts_rank_cd ts_headline setweight
  strip numnode querytree tsvector_to_array array_to_tsvector ts_delete ts_filter
  unnest generate_series generate_subscripts json_each jsonb_each json_each_text jsonb_each_text json_array_elements
  jsonb_array_elements json_array_elements_text jsonb_array_elements_text json_object_keys jsonb_object_keys
  json_to_record jsonb_to_record json_to_recordset jsonb_to_recordset regexp_split_to_table string_to_table
  jsonb_path_query json_table openjson flatten
`));

// Functions that produce rows and may stand in FROM (a table function anywhere else is refused).
export const TABLE_FUNCTIONS = new Set(words(`
  unnest generate_series generate_subscripts json_each jsonb_each json_each_text jsonb_each_text json_array_elements
  jsonb_array_elements json_array_elements_text jsonb_array_elements_text json_object_keys jsonb_object_keys
  json_to_record jsonb_to_record json_to_recordset jsonb_to_recordset regexp_split_to_table regexp_matches
  string_to_table jsonb_path_query json_table string_split openjson flatten split_to_table generate_array
  generate_date_array json_tree
`));

// Words that are followed by "(" without being function calls: clauses, operators, and type names in casts
// (x::numeric(10,2), CAST(x AS varchar(20))).
export const NOT_CALLS = new Set(words(`
  select from where in exists values as over filter within group any all some array row extract case when then else
  end and or not on using join lateral union intersect except by partition order having limit offset fetch top next
  rows range is like ilike between escape similar with recursive nulls zone at cube rollup sets tablesample system
  bernoulli repeatable table interval distinct option match against window into qualify pivot unpivot for of to asc
  desc inner outer left right full cross natural apply
  int integer bigint smallint tinyint mediumint numeric decimal dec real float float4 float8 double precision varchar
  char character varying nvarchar nchar varbit bit varbinary binary time timestamp timestamptz timetz datetime datetime2
  datetimeoffset smalldatetime number string bytes text json jsonb uuid boolean bool date money smallmoney
`));
